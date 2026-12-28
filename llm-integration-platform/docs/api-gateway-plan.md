# Nexus API gateway: models and agents as an API

Goal: let people call Nexus models (on the server or on their own devices) and, later, Nexus agents from
their own apps, using an ordinary API key and the OpenAI wire format, so existing SDKs and tools work
unchanged (`base_url = https://<your-nexus>/v1`).

## Research summary (what other local-model stacks do)

| Stack | Takeaway used here |
|---|---|
| llama.cpp `llama-server` | Already speaks `/v1/chat/completions` (stream, tools, JSON mode). The gateway proxies to it instead of re-implementing inference. It has one global `--api-key`, no per-user keys, no limits. |
| Ollama / LM Studio | Model list + on-demand load + idle unload are what people expect. Neither does per-key scopes, limits or relaying to another machine. |
| LiteLLM / OpenRouter | The gateway pattern: one endpoint, per-key budgets and rate limits, a model id decides the backend. |
| OpenAI SDKs | Need exact error shapes (`{error:{message,type,code}}`), `Retry-After` on 429, `usage` in responses, SSE ending with `[DONE]`. |

## Design

```
 your app (OpenAI SDK, curl, LangChain, Open WebUI…)
      │  Authorization: Bearer nxk_…
      ▼
 /v1/models, /v1/chat/completions      ← key check, scope, rate limit, concurrency, allow-list, field allow-list
      │
      ├─ model "name"            → llama-pool → llama-server on the Nexus host (loopback only)
      └─ model "name@<deviceId>" → device relay → the owner's own device (opt-in), long-poll + chunk posts
```

### Keys
* `nxk_` + 192 random bits, shown once, only the SHA-256 is stored (`data/api-keys.json`, mode 600).
* Per key: owner, scopes (`chat` = models, `agents` = agent runs), optional model allow-list, requests/min,
  concurrent requests, usage counters (requests, prompt/completion tokens, last used). Instant revoke.
* Managed in the web UI (**API** page) or `POST/GET/DELETE /api/gateway/keys` (signed-in people, never device tokens).

### Model power states (server models)
* Secure by default: nothing is reachable until an admin switches it on.
* One switch per model: **Off** (unreachable) → **Starting** (loading into RAM) → **Running** (shows active
  requests / idle time). "Wake on request" (default on) starts an exposed, stopped model on the first call;
  with it off, a stopped model answers `503 model_off`.
* Limits: at most 2 models resident (`GATEWAY_MAX_MODELS`), idle unload after 10 min (`GATEWAY_IDLE_MINUTES`),
  a RAM guard (weights × 1.3 + 0.3 GB must fit in half of available RAM), `max_tokens` capped at 4096.
* Child model processes are killed when the Nexus server stops or restarts.

### Models on client devices
* Opt-in per device (desktop app → Connect → "Use this device from your own apps"); off by default.
* Only the model currently loaded is shared; one request at a time; request fields allow-listed and
  `max_tokens` capped at 2048 on the device as well.
* The device **pulls** work with a long-poll (`GET /api/mobile/relay/next`) and posts text back in ~120 ms
  batches (`POST /api/mobile/relay/{id}`), so no inbound port, no push stream (Cloudflare quick tunnels hold
  event streams back), works behind NAT.
* A device's model is only callable by keys of the same owner, as `model@deviceId`. Caller disconnects are
  passed to the device, which stops generating.

### Client compatibility (OpenClaw and other agent clients)
All requests pass through one normalizer (`src/lib/gateway-normalize.ts`) shared by server and device models:
* unknown fields (`store`, `metadata`, `user`, `prompt_cache_key`, `reasoning_effort`, `service_tier`…) are
  dropped, never rejected; `max_completion_tokens` → `max_tokens`;
* `developer` role → `system`; several leading system messages are merged (many chat templates accept one);
  text-only content-part arrays become strings (image parts are kept);
* tools, `tool_choice`, `parallel_tool_calls`, JSON mode, stop, seed pass through; device answers are rebuilt
  into one completion including `tool_calls` when the caller did not stream;
* upstream errors keep their status even for streaming requests (context overflow is
  `400 context_length_exceeded`, not a broken stream);
* `GET /v1/models` advertises `context_length` and `max_output_tokens`; `GET /v1/models/{id}`,
  `POST /v1/completions`, CORS preflight, `X-Api-Key` header; `/v1/embeddings` and `/v1/responses` answer
  `501 not_supported` in OpenAI format (OpenClaw: use `api: "openai-completions"`).
* Server context is 16,384 tokens per request slot (OpenClaw sends a long system prompt and many tools).

OpenClaw provider block (the API page generates it with the caller's models and key):
```json
{ "models": { "mode": "merge", "providers": { "nexus": {
    "baseUrl": "https://YOUR-NEXUS/v1", "apiKey": "nxk_...", "api": "openai-completions",
    "models": [{ "id": "MODEL", "name": "MODEL (Nexus)", "reasoning": false, "input": ["text"],
                 "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
                 "contextWindow": 16384, "maxTokens": 4096 }] } } },
  "agents": { "defaults": { "model": { "primary": "nexus/MODEL" } } } }
```
The OpenClaw schema above is from my knowledge of its documented `models.providers` format and was not checked
against a running OpenClaw in this session; the battle test replays an OpenClaw-shaped request instead.

## Built and verified (2026-11-12)
* Key store, limits, gateway routes, llama pool, power control, web UI with tour/tooltips and a guide page
  (`/gateway/docs`), device relay + desktop client.
* **Battle test** `scripts/gateway_battle_test.py`: **47/47 passed** (report:
  `research/lab/results/gateway_battle_test.json`). Covers auth (missing/wrong/revoked key, `X-Api-Key`, user
  session refused), model listing and allow-lists, non-stream/stream/usage, `max_completion_tokens`, seed
  repeatability, stop, JSON mode, unicode, client shapes (developer role, merged system messages, content parts,
  unknown fields), bad input (n=2, empty, invalid JSON, unknown role, 2.1 MB body, missing model), tools
  (call, tool-result round trip, streamed tool deltas), an OpenClaw-shaped request (3,040-token system prompt,
  24 tools, streaming), context overflow (stream and non-stream), rpm and concurrency limits, 24 parallel
  requests across two models (p50 0.76 s, p95 2.2 s, 112 tok/s aggregate on CPU), power states (off → 503,
  six simultaneous requests wake exactly one process), eviction at two awake models, 409 when switching off a
  busy model, slot release on cancel, `/v1/completions`, 501/404 JSON, CORS, the official OpenAI SDK, and
  streaming through the public tunnel.
* Device relay end-to-end with the real desktop sharing code: non-stream, stream, cancel, unknown device.
* Not verified: the web page was not viewed in a browser (none on the build host); Android, iOS and Flutter do
  not share models yet; OpenClaw itself was not run.

### Performance limit found
On this host the gateway runs llama.cpp on CPU: the OpenClaw-shaped prompt (3k tokens) took ~10 s to the first
token with a 1.2B model, so a full OpenClaw prompt (often 10k+ tokens) would take tens of seconds. The A100 is
not usable from the gateway yet: the official Vulkan build finds no driver because the container's NVIDIA
runtime does not expose graphics/Vulkan, and there is no CUDA toolkit to build a CUDA llama.cpp. Either enable
`NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics` for the container (then the Vulkan build works) or install
the CUDA toolkit to build llama.cpp with `-DGGML_CUDA=ON`; the pool would then add `-ngl 99`.

## Roadmap
1. **Agents as an API** (designed, not shipped). The agent loop calls internal routes with the caller's
   token and can start downloads/jobs, so a key must never inherit that. Plan: a dedicated *read-only*
   agent (`nexus-advisor`: scout/recommend, catalog, job status) exposed as the model id `nexus-advisor`
   in `/v1/chat/completions` (so any OpenAI client can talk to it), tools filtered to risk `read`, a service
   identity with no write scopes, per-key step and tool-call budgets, and the full tool trace returned in
   `nexus_trace`. State-changing tools stay behind the web/desktop approval flow; an `agents:act` scope
   with webhook approval can come later.
2. GPU for the gateway (see "Performance limit found"), then `/v1/embeddings` (second llama-server with
   `--embedding`), vision input for VLMs, and a minimal `/v1/responses` adapter.
3. Android / iOS / Flutter sharing (same relay protocol; foreground-service + battery guard on phones).
4. Metering: per-key daily token budgets, usage history chart, optional email/webhook on limit.
5. Per-model API aliases ("my-assistant" → a specific model + system prompt + sampling), and a
   `x-nexus-fallback` list (try the device, fall back to the server).
6. Streaming multiplexer for more than one concurrent request per device (llama-server `-np`).

## Operating notes
* Public URL: put the Nexus server behind HTTPS. The quick tunnel works for tests: a streamed `/v1` call through
  it delivered the first token after 0.33 s. The same tunnel withheld the server's older `/api/mobile/ws`
  event stream completely, which is why devices poll instead of waiting for pushes. A named tunnel or a reverse
  proxy with buffering off is the better long-term front.
* Back up `data/api-keys.json` and `data/gateway.json`; they hold key hashes and the exposed-model list.
