/**
 * Provider-agnostic LLM client with automatic provider fallback (Vercel AI SDK 7).
 *
 * Which providers exist, their order, models and keys come from the provider registry
 * (src/lib/llm/registry.ts): env vars + the Admin → AI providers page, hot-reloaded. This file only
 * runs calls against that chain.
 *
 * A call that fails (timeout, 429, 5xx, auth, empty reply…) moves on to the next provider; a failing
 * provider is put in a short cooldown so later calls skip straight past it. Streaming calls only
 * fail over before the first token has been delivered.
 */

import { generateText, jsonSchema, streamText, Output } from 'ai';
import type { ModelMessage, ToolSet } from 'ai';
import { SchemaType } from '@google/generative-ai';
import type { Schema } from '@google/generative-ai';
import { resolveChain, buildModel, type Endpoint } from '../llm/registry';

// Re-export so existing callers that do `import { SchemaType } from '@/lib/engines/gemini'` keep working.
export { SchemaType };
export type { Schema };
export { resolveChain };
export type { Endpoint };

const env = (k: string) => (process.env[k] || '').trim();

// The SDK warns on every JSON call to OpenAI-compatible servers that don't advertise schema support;
// we state the schema in the instructions instead, so the warning is noise. LLM_SDK_WARNINGS=1 re-enables it.
(globalThis as Record<string, unknown>).AI_SDK_LOG_WARNINGS = env('LLM_SDK_WARNINGS') === '1';

// ── health / cooldown tracking (shared across route bundles via globalThis) ──

interface Health {
  calls: number;
  failures: number;
  cooldownUntil: number;
  lastError?: string;
  lastErrorAt?: number;
  lastOkAt?: number;
  lastLatencyMs?: number;
}

const g = globalThis as Record<string, unknown>;
if (!g.__nexus_llm_health) g.__nexus_llm_health = new Map<string, Health>();
const healthMap = g.__nexus_llm_health as Map<string, Health>;

function health(id: string): Health {
  let h = healthMap.get(id);
  if (!h) { h = { calls: 0, failures: 0, cooldownUntil: 0 }; healthMap.set(id, h); }
  return h;
}

function errStatus(e: unknown): number | undefined {
  const x = e as { statusCode?: number; status?: number; cause?: { statusCode?: number }; lastError?: { statusCode?: number } };
  return x?.statusCode ?? x?.status ?? x?.cause?.statusCode ?? x?.lastError?.statusCode;
}

function isRateLimit(e: unknown): boolean {
  return errStatus(e) === 429 || /rate limit|too many requests|quota/i.test(e instanceof Error ? e.message : String(e));
}

/** Milliseconds the provider asked us to wait ("try again in 11.7s", "1m2.5s", "250ms", or a Retry-After header). */
function retryAfterMs(e: unknown): number | undefined {
  const hdr = (e as { responseHeaders?: Record<string, string> })?.responseHeaders?.['retry-after'];
  if (hdr && Number.isFinite(Number(hdr))) return Number(hdr) * 1000;
  const m = /try again in\s+((?:\d+(?:\.\d+)?m(?!s))?\s*(?:\d+(?:\.\d+)?(?:ms|s))?)/i.exec(e instanceof Error ? e.message : String(e));
  if (!m || !m[1].trim()) return undefined;
  let ms = 0;
  const min = /(\d+(?:\.\d+)?)m(?!s)/.exec(m[1]); if (min) ms += Number(min[1]) * 60_000;
  const sec = /(\d+(?:\.\d+)?)s/.exec(m[1].replace(/\d+(?:\.\d+)?ms/, '')); if (sec) ms += Number(sec[1]) * 1000;
  const mil = /(\d+(?:\.\d+)?)ms/.exec(m[1]); if (mil) ms += Number(mil[1]);
  return ms > 0 ? ms : undefined;
}

/** If every provider is rate limited and the soonest one recovers within this, wait once and retry the chain. */
const MAX_RATE_WAIT_MS = 20_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function errMessage(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.replace(/(key|token|bearer)[=:\s]+[A-Za-z0-9_\-]{12,}/gi, '$1=***').slice(0, 300);
}

/** How long to skip a provider after this error. 0 = request-specific, don't penalise the provider. */
function cooldownMs(e: unknown): number {
  const st = errStatus(e);
  // Some providers (Google) report a bad key as HTTP 400 — treat by message as an auth failure.
  if (/api key not valid|invalid api key|incorrect api key|missing authentication|unauthorized|authentication/i.test(errMessage(e))) {
    return 5 * 60_000;
  }
  if (st === 401 || st === 403) return 5 * 60_000;   // bad/expired key
  if (st === 404) return 5 * 60_000;                 // unknown model
  if (isRateLimit(e)) {                              // rate / quota limited: back off exactly as long as asked
    const hint = retryAfterMs(e);
    return hint !== undefined ? Math.min(Math.max(hint + 500, 1000), 120_000) : 60_000;
  }
  if (st === 400 || st === 422) return 0;            // this request was the problem
  return 30_000;                                     // 5xx, network, timeout, empty reply
}

function markOk(ep: Endpoint, startedAt: number) {
  const h = health(ep.id);
  h.calls++;
  h.cooldownUntil = 0;
  h.lastOkAt = Date.now();
  h.lastLatencyMs = Date.now() - startedAt;
}

function markFail(ep: Endpoint, e: unknown) {
  const h = health(ep.id);
  h.calls++;
  h.failures++;
  h.lastError = errMessage(e);
  h.lastErrorAt = Date.now();
  h.cooldownUntil = Date.now() + cooldownMs(e);
}

/** Healthy endpoints first (config order), then ones in cooldown as a last resort. */
function orderedChain(): Endpoint[] {
  const now = Date.now();
  const chain = resolveChain();
  return [
    ...chain.filter((ep) => health(ep.id).cooldownUntil <= now),
    ...chain.filter((ep) => health(ep.id).cooldownUntil > now),
  ];
}

/** Clears provider health/cooldown state (used by tests and the admin tooling). */
export function resetLLMHealth() {
  healthMap.clear();
}

export function getLLMStatus() {
  const now = Date.now();
  return resolveChain().map((ep, i) => {
    const h = health(ep.id);
    return {
      order: i + 1,
      id: ep.id,
      provider: ep.provider,
      model: ep.model,
      host: ep.baseURL ? new URL(ep.baseURL).host : ep.kind,
      state: h.cooldownUntil > now ? 'cooling-down' : 'ready',
      cooldownSeconds: Math.max(0, Math.ceil((h.cooldownUntil - now) / 1000)),
      calls: h.calls,
      failures: h.failures,
      lastError: h.lastError,
      lastOkAt: h.lastOkAt,
      lastLatencyMs: h.lastLatencyMs,
    };
  });
}

/** Per-attempt timeout for plain calls. Cloud providers 30 s (LLM_CLOUD_TIMEOUT_MS); `custom` uses LLM_TIMEOUT_MS (local reasoning models need more). */
function timeoutFor(ep: Endpoint): number {
  const pick = (k: string) => { const n = Number(env(k)); return Number.isFinite(n) && n > 0 ? n : 30000; };
  return ep.provider === 'custom' ? pick('LLM_TIMEOUT_MS') : pick('LLM_CLOUD_TIMEOUT_MS');
}

function anySignal(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const real = signals.filter((s): s is AbortSignal => !!s);
  if (real.length === 0) return undefined;
  if (real.length === 1) return real[0];
  return (AbortSignal as unknown as { any: (s: AbortSignal[]) => AbortSignal }).any(real);
}

/**
 * Run `fn` against each endpoint in turn until one succeeds.
 * `userSignal` aborting (user pressed stop) is never treated as a provider failure.
 * `canFailover` lets streaming callers refuse to switch once output has started.
 */
async function withFallback<T>(
  timeoutMs: (ep: Endpoint) => number,
  fn: (ep: Endpoint, signal: AbortSignal, maxRetries: number) => Promise<T>,
  opts: { userSignal?: AbortSignal; canFailover?: () => boolean } = {},
): Promise<T> {
  for (let round = 0; ; round++) {
    const chain = orderedChain();
    const failures: string[] = [];
    let soonestRetry: number | undefined;
    for (let i = 0; i < chain.length; i++) {
      const ep = chain[i];
      const isLast = i === chain.length - 1;
      const t0 = Date.now();
      const timer = AbortSignal.timeout(timeoutMs(ep));
      const signal = anySignal([timer, opts.userSignal])!;
      try {
        const out = await fn(ep, signal, isLast ? 1 : 0);
        markOk(ep, t0);
        return out;
      } catch (e) {
        if (opts.userSignal?.aborted) throw e;
        const timedOut = timer.aborted;
        const err = timedOut ? new Error(`timed out after ${timeoutMs(ep)}ms`) : e;
        markFail(ep, err);
        failures.push(`${ep.id}: ${errMessage(err)}`);
        if (opts.canFailover && !opts.canFailover()) throw err;
        if (isRateLimit(err)) {
          const hint = retryAfterMs(err);
          if (hint !== undefined) soonestRetry = Math.min(soonestRetry ?? Infinity, hint);
        }
        if (!isLast) console.warn(`[llm] ${ep.id} failed (${errMessage(err)}) — falling back to ${chain[i + 1].id}`);
      }
    }
    // Everything failed. If it was rate limiting that clears soon, wait and try the chain once more.
    if (round === 0 && soonestRetry !== undefined && soonestRetry <= MAX_RATE_WAIT_MS) {
      console.warn(`[llm] all providers rate limited — waiting ${Math.ceil(soonestRetry / 1000)}s then retrying`);
      await sleep(soonestRetry + 300);
      continue;
    }
    throw new Error(`All LLM providers failed — ${failures.join(' | ')}`);
  }
}

/** Convert a Google-SDK Schema (with SchemaType.* enum values) to plain JSON Schema. */
function toJsonSchema(s: Schema): Record<string, unknown> {
  const raw = s as unknown as Record<string, unknown>;
  const rawType = raw.type;
  const type =
    typeof rawType === 'string' ? rawType.toLowerCase() : String(rawType || 'string').toLowerCase();

  const out: Record<string, unknown> = { type };
  if (raw.description) out.description = raw.description;
  if (raw.enum) out.enum = raw.enum;
  if (raw.items) out.items = toJsonSchema(raw.items as Schema);
  if (raw.properties) {
    const props = raw.properties as Record<string, Schema>;
    out.properties = Object.fromEntries(
      Object.entries(props).map(([k, v]) => [k, toJsonSchema(v)]),
    );
  }
  if (raw.required) out.required = raw.required;
  return out;
}

export async function callLLM(systemPrompt: string, userPrompt: string): Promise<string> {
  return withFallback(timeoutFor, async (ep, signal, maxRetries) => {
    const { text } = await generateText({
      model: buildModel(ep),
      instructions: systemPrompt,
      prompt: userPrompt,
      abortSignal: signal,
      maxRetries,
    });
    if (!text || text.trim().length === 0) throw new Error('Empty response from LLM');
    return text;
  });
}

export async function* callLLMStream(
  systemPrompt: string,
  userPrompt: string,
): AsyncGenerator<string> {
  for (let round = 0; ; round++) {
    const chain = orderedChain();
    const failures: string[] = [];
    let soonestRetry: number | undefined;
    for (let i = 0; i < chain.length; i++) {
      const ep = chain[i];
      const isLast = i === chain.length - 1;
      const t0 = Date.now();
      // The timeout guards time-to-first-token only; once text flows we never switch providers.
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutFor(ep));
      let got = false;
      try {
        let streamError: unknown;
        const result = streamText({
          model: buildModel(ep), instructions: systemPrompt, prompt: userPrompt, abortSignal: ctrl.signal, maxRetries: isLast ? 1 : 0,
          onError: ({ error }) => { streamError = error; },
        });
        for await (const chunk of result.textStream) {
          if (!chunk) continue;
          if (!got) { got = true; clearTimeout(timer); }
          yield chunk;
        }
        clearTimeout(timer);
        if (streamError) throw streamError;
        if (!got) throw new Error('Empty response from LLM');
        markOk(ep, t0);
        return;
      } catch (e) {
        clearTimeout(timer);
        const err = !got && ctrl.signal.aborted ? new Error(`no response within ${timeoutFor(ep)}ms`) : e;
        markFail(ep, err);
        if (got) throw err; // already streamed text to the caller — can't restart cleanly
        failures.push(`${ep.id}: ${errMessage(err)}`);
        if (isRateLimit(err)) {
          const hint = retryAfterMs(err);
          if (hint !== undefined) soonestRetry = Math.min(soonestRetry ?? Infinity, hint);
        }
        if (!isLast) console.warn(`[llm] ${ep.id} failed (${errMessage(err)}) — falling back to ${chain[i + 1].id}`);
      }
    }
    if (round === 0 && soonestRetry !== undefined && soonestRetry <= MAX_RATE_WAIT_MS) {
      console.warn(`[llm] all providers rate limited — waiting ${Math.ceil(soonestRetry / 1000)}s then retrying`);
      await sleep(soonestRetry + 300);
      continue;
    }
    throw new Error(`All LLM providers failed — ${failures.join(' | ')}`);
  }
}

export async function callLLMJSON<T>(
  systemPrompt: string,
  userPrompt: string,
  responseSchema: Schema,
  opts: { maxOutputTokens?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const rawSchema = toJsonSchema(responseSchema);
  const schema = jsonSchema<T>(rawSchema as never);
  // Structured output can be slow (reasoning models), so JSON calls get 120 s per provider.
  return withFallback(() => 120000, async (ep, signal, maxRetries) => {
    // OpenAI-compatible servers vary in structured-output support, so the schema is also stated in
    // the instructions; the SDK still validates the reply against it.
    const instructions = ep.kind === 'openai-compatible'
      ? `${systemPrompt}\n\nRespond with only a JSON value that matches this JSON Schema:\n${JSON.stringify(rawSchema)}`
      : systemPrompt;
    const { output } = await generateText({
      model: buildModel(ep),
      instructions,
      prompt: userPrompt,
      output: Output.object({ schema }),
      abortSignal: signal,
      maxRetries,
      ...(opts.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens } : {}),
    });
    return output as T;
  }, { userSignal: opts.signal });
}

export interface ToolTurnResult {
  text: string;
  toolCalls: { toolCallId: string; toolName: string; args: unknown }[];
}

/**
 * One model step with native tool calling. Tools carry no execute function, so the SDK
 * returns the requested calls and the caller runs them (agent-v2 applies its policy gate there).
 */
export async function callLLMWithTools(
  systemPrompt: string,
  messages: ModelMessage[],
  tools: ToolSet,
): Promise<ToolTurnResult> {
  return withFallback(() => 60000, async (ep, signal, maxRetries) => {
    const result = await generateText({
      model: buildModel(ep), instructions: systemPrompt, messages, tools, abortSignal: signal, maxRetries,
    });
    return {
      text: result.text ?? '',
      toolCalls: (result.toolCalls ?? []).map(c => ({ toolCallId: c.toolCallId, toolName: c.toolName, args: c.input })),
    };
  });
}

/**
 * Streaming variant of callLLMWithTools: reports text as it arrives and resolves with the tool calls.
 * Aborting `signal` stops the request (the SDK throws an AbortError, which the caller treats as a stop).
 * If a provider fails before any text has been delivered, the next provider is tried transparently.
 */
export async function callLLMWithToolsStream(
  systemPrompt: string,
  messages: ModelMessage[],
  tools: ToolSet,
  opts: { signal?: AbortSignal; onText?: (delta: string) => void },
): Promise<ToolTurnResult> {
  let delivered = false;
  return withFallback(
    () => 60000,
    async (ep, signal, maxRetries) => {
      let streamError: unknown;
      const result = streamText({
        model: buildModel(ep), instructions: systemPrompt, messages, tools, abortSignal: signal, maxRetries,
        onError: ({ error }) => { streamError = error; },
      });
      for await (const delta of result.textStream) {
        if (delta) { delivered = true; opts.onText?.(delta); }
      }
      if (streamError) throw streamError;
      const [text, toolCalls] = await Promise.all([result.text, result.toolCalls]);
      return {
        text: text ?? '',
        toolCalls: (toolCalls ?? []).map(c => ({ toolCallId: c.toolCallId, toolName: c.toolName, args: c.input })),
      };
    },
    { userSignal: opts.signal, canFailover: () => !delivered },
  );
}

/** Direct single-endpoint ping used by the status/probe route (no fallback). */
export async function probeEndpoint(ep: Endpoint): Promise<{ ok: boolean; latencyMs: number; reply?: string; error?: string }> {
  const t0 = Date.now();
  try {
    const { text } = await generateText({
      model: buildModel(ep),
      prompt: 'Reply with the single word: pong',
      abortSignal: AbortSignal.timeout(Math.max(timeoutFor(ep), 20000)),
      maxRetries: 0,
    });
    return { ok: !!text.trim(), latencyMs: Date.now() - t0, reply: text.trim().slice(0, 40) };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - t0, error: errMessage(e) };
  }
}
