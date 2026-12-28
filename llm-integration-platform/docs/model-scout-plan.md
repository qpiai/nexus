# Model Scout — plan for a dynamic, safety-gated recommendation agent

Status: **All phases (0–4) implemented** (2026-11-11).

### Implemented
| Area | Where |
|---|---|
| Scorer fix: every quantization compared per model, ≥4-bit preferred, 2-bit excluded, VRAM-aware (90% margin, laptop-aware VRAM table, unknown VRAM never assumed), bandwidth-based CPU speed, headroom-rewarding fit, MoE active params, recency | `src/lib/model-scoring.ts`, `src/lib/constants.ts` |
| Catalog refresh (58 models, verified on HF): Ornith 1.5, Qwen 3.5/3.6/3.8, LFM3/LFM2.5 incl. MoE, Gemma 4, Granite 4.2, Nemotron Dory, gpt-oss; every entry has `ggufArch`, `releasedAt`, capabilities | `src/lib/constants.ts` |
| Runtime gate (bundled llama.cpp b8533 arch list; fail closed) | `src/lib/runtime-profiles.ts` |
| Optional task profile (form → agents → scorer/scout) | `src/lib/task-profile.ts`, `src/app/page.tsx`, `agent-panel.tsx` |
| Live scout: discovery, artifacts, trust/runtime/memory/disk gates, ranking | `src/lib/scout/*` |
| APIs: `POST /api/scout/recommend`, `POST/GET/DELETE /api/scout/download` | `src/app/api/scout/*` |
| Verified downloads (pinned commit, SHA-256, HF-only redirects, trust re-check, disk check, provenance in `output/_downloads`) | `src/lib/scout/download.ts` |
| 4-agent pipeline chooses only among gated options; code writes the final line | `src/lib/engines/agent-system.ts` |
| Agent-v2 tools: `hf_search_models`, `hf_list_quantizations`, `hf_inspect_repo`, `hf_read_model_card`, `scout_recommend`, `download_model` (approval), `download_status` | `src/lib/agent-v2/registry.ts` |
| Download UI for ready-made picks | `src/components/pipeline/scout-download.tsx` |
| Tests: scenarios, task profile, scout/gates/artifacts/downloads (fake HF) | `__tests__/scoring-scenarios.test.ts`, `task-profile.test.ts`, `scout.test.ts` |

### Phase 2 (implemented)
| Area | Where |
|---|---|
| llama.cpp b11972 bundled for Windows/Linux (Vulkan + CPU), macOS arm64 (Metal) and x64; SHA-256-verified; `runtime.json` manifest per platform | `nexus-desktop-v2/scripts/update-llama-cpp.mjs`, `bin/*/runtime.json` |
| Android pinned to the same commit via CMake FetchContent; JNI bridge ported (removed `common_batch_*`, target `llama-common`); compiled + linked against b11972 on host | `nexus-android-v7/app/src/main/cpp/` |
| Devices report a measured profile (RAM total/available, disk, GPUs the runtime can actually use via `--list-devices`, form factor, runtime build + archs); live free values with every metrics update | `nexus-desktop-v2/src/device-profile.js`, Android `NexusApiClient.kt`, `src/lib/device-profile.ts` |
| Server: per-device runtime gate (reported archs; build-only → known build; unknown/old → legacy b8533); scout/agents use the measured profile via `deviceId` (owner only); offline options held to live free memory | `src/lib/runtime-profiles.ts`, `src/lib/scout/scout.ts`, `/api/scout/recommend`, `/api/agents/run` |
| Client guards: GGUF header reader, load plan (arch check, RAM ≤ min(70% total, 85% available) + usable VRAM, context shrink, refuse with reason), llama.cpp `--fit` for GPU layers, disk check before download, memory watchdog, safe file names | `nexus-desktop-v2/src/gguf.js`, `load-plan.js`, `main.js` |
| Home form: "Use a connected device" picker | `src/app/page.tsx` |
| Providers: AI SDK 7 on Node 22; registry with presets + any provider by name (`LLM_<NAME>_*`); admin page with hot-reload, encrypted keys, live model lists, tests | `src/lib/llm/*`, `/admin/providers`, `/api/llm/providers*` |

### Phases 3 and 4 (implemented)
| Area | Where |
|---|---|
| "Validate on this device": server fetches the build if needed (verified), the device downloads it from the server (SHA-256 + size checked, server-relative URL only), plans, loads, runs a task-matched suite (+ optional heat soak), reports its load plan and results | `src/lib/scout/validate.ts`, `/api/scout/validate`, `nexus-desktop-v2/src/main.js` (`ensureModelFile`) |
| Observed-performance store (per device and per device class; outcome ok/refused/load_failed/error; tok/s, TTFT, pass rate, peak temp, throttling) | `src/lib/scout/observed.ts`, `data/observed-perf.json`, `/api/scout/observed` |
| Learning loop in the scout: measured tok/s replaces estimates; a build refused/failed on this device is rejected; similar-device failures, low pass rate, heat and throttling become warnings/penalties; options carry a `measured` badge | `src/lib/scout/scout.ts` |
| One engine: 4-agent UI and agent-v2 `recommend` both choose only among scout options; code writes the final line | `src/lib/engines/agent-system.ts`, `src/lib/scout/choose.ts`, `/api/agent/v2` |
| Agents panel: all safety-checked options with measured badges, "Use this", and "Validate on your device" with live progress | `src/components/pipeline/scout-options.tsx` |
| Golden scenarios through the scout (laptop+RTX 4060, phone, Mac M3, Pi, server) asserting safety invariants on every option | `__tests__/phase34.test.ts` |

### Known limits
* Typed-in devices (not registered) still use form values. Nemotron `dory` is unsupported by llama.cpp b11972 and stays filtered.
* Android/iOS apps were not built here (no SDK/NDK/Xcode); Android native code was compiled and linked against b11972 on the host, Kotlin changes are unverified by a compiler.
* Only GGUF is downloaded by the server; MLX/FP8/NVFP4/AWQ builds are listed as "external" — later phase.
* Vision projector download is supported by the API (`withProjector`) but chat does not yet load projectors for downloaded GGUFs.
* Benchmark numbers from model cards are read by agents (with citations) but not yet parsed into the deterministic ranker.

## 1. Why the current agent recommended "16-bit FP16 DeepSeek-R1 1.5B" for a 16 GB / RTX 4060 laptop

| # | Root cause | Where |
|---|---|---|
| 1 | **Static, stale catalog.** ~40 hand-written entries. No Ornith, LFM3, Gemma 4, Nemotron, Qwen 3.6/3.8-Flash. Qwen 3.5 0.8B/2B and Qwen 3.8 27B are tagged `VLM`, so `getModelNameListAnnotated()` (LLM-only) hides them from the agents. | `src/lib/constants.ts` |
| 2 | **Wrong quantization rule.** `selectBestQuantization` picks the *highest precision that fits* for each model, so small models get FP16 and compete against nothing larger at Q4. Evidence says a 9B at Q4 beats a 1.5B at FP16 by a wide margin. | `src/lib/model-scoring.ts` |
| 3 | **Quality is a guess.** `baseQualityScore` = parameter-count bucket + hand-set family bumps (`deepseek: +3` is the highest). No benchmarks, no recency. | `model-scoring.ts` |
| 4 | **VRAM ignored for the budget.** Fit uses 70% of *system* RAM only; an 8 GB GPU never changes the pick. | `model-scoring.ts` |
| 5 | **Only one acquisition path.** The platform only knows "quantize it yourself", so it can't use official/QAT builds that are both better and instant. | quantize route |
| 6 | **The 4 v1 agents have no tools.** They paraphrase the scorer's table; "research" is 3 fixed Tavily queries. | `agent-system.ts` |
| 7 | **The user's task is never asked for.** The scorer already supports use cases (`general`, `coding`, `reasoning`, `chat`, `multimodal`, `embedding`), but both callers hardcode `'general'` and the device form (`src/app/page.tsx`) has no field for it. A coding-agent user and a phone chatbot user get the same answer. | `agent-system.ts:169`, `agent-v2/verify.ts:115` |

What is already right and must be kept: agent-v2's *LLM proposes → deterministic code verifies → feedback* loop, the policy gate (risk classes, approvals in code not prompts), the SSRF guard, and the new remote-eval + telemetry path to devices.

## 2. What the research shows (Nov 2026)

* **The landscape changes weekly.** Since July: Qwen 3.6 27B / 35B-A3B, Qwen 3.8 27B and 3.8-Flash-Next, LiquidAI LFM3 1.7B / LFM3-VL / LFM2.5 MoE (8B-A1B, 24B-A2B), Gemma 4 (E2B/E4B/12B/26B-A4B/31B), NVIDIA Nemotron-Labs Dory 4B, MiniCPM5 2B, Granite 4.2 in FP8/NVFP4/MXFP4. Any hardcoded list is stale within a month → **discovery must be live**.
* **Pre-built artifacts usually exist and are often better than what we would produce:**
  * Official QAT: `google/gemma-4-*-it-qat-q4_0-gguf` (trained for 4-bit — quality loss far below post-hoc Q4).
  * Quantization-aware distillation: `LiquidAI/LFM3-1.7B-GGUF` ships `LFM3-1.7B-QAD-Q4_0.gguf`.
  * Vendor quants: `ornith-ai/Ornith-1.5-9B-GGUF` (Q4_K_M 5.78 GB … Q8_0 9.79 GB), `-FP8`, `-NVFP4`, `-MLX-4bit`; `Qwen/Qwen3.8-27B-FP8`, `Qwen/Qwen3.5-*-GPTQ-Int4`.
  * Expert community quants: unsloth dynamic (`UD-IQ3_XXS`, `UD-Q4_K_XL`…), bartowski imatrix, lmstudio-community MLX.
* **Hugging Face's API gives hard facts** (no LLM guessing needed): exact file size + SHA-256 per file, GGUF metadata (architecture, context length, parameter count, chat template → tool-call support), license, gated flag, `base_model` lineage, and `filter=base_model:quantized:<repo>` lists every quant of a model.
* **Tool-calling specialists exist.** Ornith-1.5-9B (Qwen3.5 base, MIT): self-reported SWE-bench Verified 70.6 vs 53.2 and MCP-Atlas (tool use) 54.2 vs 46.8 for Qwen3.5-9B. Qwen3.8-27B: Terminal-Bench 2.1 73.0, Apache-2.0, 262k ctx. (Vendor numbers — treated as evidence with citation, not truth.)
* **Safety hazards found in the data:**
  * Derivative lists mix trusted quantizers with "uncensored / abliterated" re-uploads that rank high by downloads.
  * **Our bundled llama.cpp (b8533) cannot load `lfm3` or `gemma4`.** Recommending LFM3 or Gemma-4-QAT to today's desktop client would fail at load time. Format/runtime compatibility must be a hard gate.
  * FP8 needs Ada/Hopper-class GPUs + vLLM/SGLang; NVFP4 needs Blackwell. They are server artifacts, never edge.

## 3. Principles

1. **LLM proposes, code disposes.** Safety, memory, compatibility and trust are deterministic gates in code. The LLM never gets the final word on whether something runs.
2. **Facts from sources, not model memory.** Sizes/hashes/arch/ctx/license from the HF API; quality claims from cards/benchmarks *with citations*.
3. **Measure before estimating.** Prefer the device's measured free RAM/VRAM/disk and runtime capabilities over typed-in specs; prefer measured tok/s/temperature (remote eval) over formulas.
4. **Never break the device.** Margins are enforced three times: at recommend time (server), before download (client), before load (client). A refusal with a reason is always better than an OOM.
5. **Pull, don't rebuild.** If a good GGUF / FP8 / MLX / QAT build already exists, download it instead of re-quantizing: no wasted GPU hours, minutes instead of hours, and usually better quality (QAT/imatrix/vendor calibration beat our generic quantization). Order: official/QAT/vendor build > trusted community quant > quantize locally (only when nothing suitable exists).
6. **Bigger model at sane bits beats small model at full precision** — down to ~Q4 (QAT) / ~Q3 (imatrix/dynamic); below that, quality cliffs and the rule flips.
7. **Data-driven config, not code edits.** Trusted publishers, watch-list families, margins and budgets live in one config file.
8. **Ask what the model is for.** The task decides the model *type* (instruct vs thinking vs tool-calling vs vision) before size and bits are chosen.

## 4. Architecture

```
            ┌────────────── Device profile (measured) ──────────────┐
            │ RAM total/free · VRAM per GPU · disk free · CPU flags │
            │ OS · runtime + llama.cpp build + supported archs      │
            └───────────────┬───────────────────────────────────────┘
                            ▼
 user goal ──► Scout agent (tool loop, budgeted) ──► candidates (artifacts)
                │  tools: hf_search · hf_quantizations · hf_inspect
                │         hf_card · web_search · read_web_source
                ▼
        Deterministic gates  ──── reject + reason ───► back to agent
        1 trust & license   2 runtime/format compat
        3 memory fit w/ margin (exact file size + KV)   4 disk / thermal
                ▼
        Ranker (evidence-weighted) ─► top-3 with citations + margins
                ▼
   optional: validate on device (download → load → remote eval:
             smoke prompts · tok/s · temp soak)  ──► observed-perf store
                ▼
        Recommendation (structured + legacy "RECOMMENDATION:" line)
```

### 4.0 Task profile (new, optional user input)
Added to the device form (`src/app/page.tsx`) under the existing fields, all optional, so nothing breaks for users who skip it:

* **Primary task** (chips, multi-select): Chat / assistant · Coding · Agents & tool calling · Reasoning / math · Vision (images, OCR) · Summarize / extract · Offline / privacy-first · Embeddings / RAG.
* **Priority** (one): Best quality · Balanced · Fastest replies · Lowest battery/heat.
* **Context needed**: short (≤ 8k) · documents (32k) · long (128k+).
* **Free-text notes**: e.g. "terminal coding agent with MCP tools, must run offline on the plane".

Sent as `task: { types[], priority, context, notes }` on `AgentRunRequest` and in the scout's tool calls. How it is used:

| Signal | Effect on the recommendation |
|---|---|
| Agents / tool calling | Require a chat template with tool-call support (read from GGUF metadata); boost tool-use specialists (e.g. Ornith 1.5, Qwen 3.8) and agentic benchmarks (MCP-Atlas, BFCL, Terminal-Bench); enable tool-calling smoke test in validation |
| Reasoning / math | Prefer **thinking** models / thinking mode (e.g. Qwen 3.8 `reasoning_effort`, LFM *Thinking*); allow slower tok/s; budget extra context for the reasoning trace |
| Chat / fastest replies | Prefer **instruct** (non-thinking) models or thinking disabled; weight tok/s and TTFT higher |
| Coding | Boost code benchmarks (SWE-bench, LiveCodeBench); prefer ≥ 7B where memory allows |
| Vision | Require an `mmproj` / vision tower artifact and count its memory |
| Lowest battery/heat | Prefer small/MoE-low-active models; require a passed thermal soak on mobile/edge |
| Context needed | Sets the target `ctx` used in the memory gate (and rejects models whose `ctxMax` is smaller) |
| Free-text notes | Interpreted by the LLM into the fields above (structured, shown back to the user for confirmation); never overrides a safety gate |

The recommendation explains the choice in these terms, e.g. "tool-calling model because you chose *Agents*; instruct mode because you chose *Fastest replies*", plus the recommended runtime settings from the model card (thinking on/off, sampling).

### 4.1 Deployable artifact (new core type)
`{ repo, files[], format: GGUF|MLX|AWQ|GPTQ|FP8|NVFP4|SAFETENSORS, quant: Q4_K_M|QAT-Q4_0|QAD-Q4_0|UD-IQ3_XXS|…, sizeBytes, sha256, arch, params, activeParams, ctxMax, toolTemplate, license, gated, publisher, provenance: official|qat|vendor|community|self-quantize, baseModel, sources[] }`
Acquisition = `download` (artifact exists) or `quantize` (fallback through the existing pipeline).

### 4.2 Gates (deterministic, unit-tested)
1. **Trust & security** — publisher tiers (official / known quantizers / other → needs approval); block uncensored/abliterated unless explicitly enabled; license allow-list (flag non-commercial/"other"); gated needs HF_TOKEN; only `.gguf`/`.safetensors`/MLX (never pickle `.bin`/`.pt`); SHA-256 verified after download; max artifact size.
2. **Runtime compatibility** — `arch ∈ device.runtime.supportedArchs`; format ∈ device engine formats (GGUF: desktop/Android; MLX: Apple only; FP8: Ada+/Hopper server; NVFP4: Blackwell server).
3. **Memory with margin** — `weights (exact file bytes) + KV(ctx, from GGUF n_layers/n_kv_heads/head_dim, hybrid/linear-attention aware) + compute buffer + runtime overhead`
   must be ≤ `min(totalRAM × 0.70, freeRAM × 0.85)` (CPU path) or ≤ `VRAM × 0.90` (full GPU) with partial-offload math in between. Context is reduced to fit (min 2k); if it still doesn't fit → reject. Margin % reported.
4. **Disk & thermal** — disk free ≥ 1.25 × size; mobile/edge: sustained-load cap and prefer configs that passed a thermal soak.

### 4.3 Ranking
Evidence-weighted score (explainable), with weights chosen by the task profile (4.0): task benchmarks from cards/leaderboards (normalized, cited) · use-case fit (tool calling → template + agentic benchmarks) · quantization quality (QAT/QAD > imatrix/dynamic > K-quant > naive; penalty curve below 4 / 3 bits) · predicted tok/s (bandwidth ÷ exact bytes per token, MoE uses active params) · recency · provenance. Unknown quality → conservative prior, never a bonus.

### 4.4 Agent behaviour
agent-v2 loop + new tools, a scout system prompt that *requires* discovery → inspection → gate check → proposal, and budgets (max tool calls, tokens; HF responses cached 24 h — matters with Groq's 8k TPM limit). Output: structured JSON (artifact, acquisition, memory + margin, expected tok/s, risks, sources) **plus** the legacy `RECOMMENDATION:` line so the current UI keeps working.

### 4.5 Device-side defense in depth (desktop/Windows first)
* Client reports runtime facts: llama.cpp build, supported archs, GPU name + VRAM (nvidia-smi / DXGI), free RAM/disk.
* Before download: re-check disk + RAM; verify SHA-256 after download.
* Before load: re-check fit; pick `--ctx-size` and `--n-gpu-layers` from the fit math instead of the current fixed `--n-gpu-layers 99`; refuse with a reason instead of crashing; watchdog unloads on memory pressure.

### 4.6 Learning loop
Every remote eval writes `(device class, artifact) → tok/s, TTFT, peak temp, throttle ratio, pass rate`. The ranker prefers observed numbers over estimates as they accumulate.

## 5. Phases

| Phase | Scope | Outcome |
|---|---|---|
| **0 — stop the bleeding** (small) | Optional task inputs on the device form, passed through to the scorer (replacing hardcoded `'general'`); fix quant rule (bigger-at-Q4 ≥ small-at-FP16), VRAM-aware budget, include text-capable VLMs, refresh seed catalog (Qwen 3.5/3.6/3.8, Ornith 1.5, LFM3/LFM2.5, Gemma 4 QAT, Nemotron Dory, MiniCPM5) tagged with runtime-arch requirements | Sensible answers today even with no network |
| **1 — scout + artifacts** | HF tools, artifact type, trust/compat/memory gates, structured output, prebuilt **download** path with SHA-256 (approval-gated, `long_running`), config file | Live discovery; skip quantization when a good artifact exists |
| **2 — device truth** | Measured profile from clients (Windows first), runtime-arch gate, client-side pre-download/pre-load checks, fit-driven ctx/GPU layers; update bundled llama.cpp (needed for LFM3/Gemma 4) | Device can't be broken by a recommendation |
| **3 — validate & learn** | "Validate on device" step via remote eval; observed-perf store feeding the ranker | Recommendations backed by measurements |
| **4 — unify** | Route the v1 4-agent UI through the scout engine; golden-scenario tests (8 GB phone, 16 GB + RTX 4060 laptop, M3 18 GB, Pi 8 GB, 80 GB server) | One engine, regression-proof |

## 6. Decisions needed

1. Publisher trust: auto-allow official + unsloth/bartowski/lmstudio-community; others need approval; block uncensored/abliterated? (recommended: yes)
2. Downloads of multi-GB artifacts always require approval? (recommended: yes)
3. Margins: RAM ≤ 70% total and ≤ 85% free; VRAM ≤ 90%; disk ≥ 1.25×? (recommended defaults)
4. Update the bundled llama.cpp in the desktop/Android clients (required for LFM3 / Gemma 4)?
5. Provide `HF_TOKEN` for gated models (Llama, some Gemma)?
6. Start with Phase 0 + 1, or Phase 0 only first?
7. Task chips: is the list in 4.0 right for your users (add/remove any, e.g. "Speech", "Translation")?
