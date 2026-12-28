/**
 * Chat with a GGUF model on the server through the shared llama-server pool (the same processes the API
 * gateway uses).
 *
 * Replaces the old one-process-per-message runner (scripts/infer_gguf.py), which:
 *  - reloaded the model for every message (slow),
 *  - reported the *prompt* length as "tokens generated" (its regex matched "prompt eval time" first), so the
 *    token count and tok/s grew with the conversation,
 *  - decoded output one byte at a time (curly quotes and emoji became "���"),
 *  - leaked llama.cpp's "[end of text]" marker,
 *  - and forced a ChatML prompt on every model.
 * llama-server applies each model's own chat template, keeps the model loaded, accepts images when a
 * projector is present, and reports exact timings.
 */
import path from 'path';
import { acquire, stateOf } from './llama-pool';
import { projectorFor } from './projectors';

export interface ChatMsg { role: 'system' | 'user' | 'assistant'; content: string }

export interface ChatMetrics {
  /** Tokens the model generated for this answer. */
  tokens_generated: number;
  /** Generation speed (decode only), tokens per second. */
  tokens_per_sec: number;
  /** Whole request, ms (includes loading the model if it was asleep). */
  time_ms: number;
  /** Tokens in the prompt (history + question) and how long reading it took. */
  prompt_tokens: number;
  prompt_ms: number;
  prompt_tokens_per_sec: number;
  /** Time to the first visible token, ms. */
  ttft_ms: number;
  /** Time spent starting the model for this request (0 when it was already running). */
  load_ms: number;
  /** Tokens reused from the previous turn (prompt cache). */
  cached_tokens: number;
}

/** Turn llama-server's `timings` block into the metrics the clients show. Exported for tests. */
export function metricsFromTimings(t: Record<string, number> | undefined, wallMs: number, ttftMs: number, loadMs: number, fallbackTokens: number): ChatMetrics {
  const predictedN = t?.predicted_n ?? fallbackTokens;
  const predictedMs = t?.predicted_ms ?? 0;
  const promptN = t?.prompt_n ?? 0;
  const promptMs = t?.prompt_ms ?? 0;
  const tps = t?.predicted_per_second ?? (predictedMs > 0 ? (predictedN / predictedMs) * 1000 : 0);
  const pps = t?.prompt_per_second ?? (promptMs > 0 ? (promptN / promptMs) * 1000 : 0);
  return {
    tokens_generated: predictedN,
    tokens_per_sec: Math.round(tps * 10) / 10,
    time_ms: Math.round(wallMs),
    prompt_tokens: promptN,
    prompt_ms: Math.round(promptMs),
    prompt_tokens_per_sec: Math.round(pps * 10) / 10,
    ttft_ms: Math.round(ttftMs),
    load_ms: Math.round(loadMs),
    cached_tokens: t?.cache_n ?? 0,
  };
}

/**
 * Build OpenAI-style messages; the image (if any) is attached to the last user message, picture first and then the
 * question. Small vision models such as SmolVLM answer from the picture only in that order (question first, they
 * answered colour questions with "Triangle" or "No shapes are shown"); the phone app already sends picture first.
 */
export function buildMessages(messages: ChatMsg[], image?: string): unknown[] {
  const clean = messages
    .filter((m) => m && typeof m.content === 'string' && ['system', 'user', 'assistant'].includes(m.role))
    .map((m) => ({ role: m.role, content: m.content }));
  if (!image) return clean;
  const url = image.startsWith('data:') ? image : `data:image/jpeg;base64,${image}`;
  for (let i = clean.length - 1; i >= 0; i--) {
    if (clean[i].role === 'user') {
      (clean as unknown[])[i] = { role: 'user', content: [{ type: 'image_url', image_url: { url } }, { type: 'text', text: clean[i].content || 'Describe this image.' }] };
      return clean;
    }
  }
  return [...clean, { role: 'user', content: [{ type: 'image_url', image_url: { url } }, { type: 'text', text: 'Describe this image.' }] }];
}

export class ChatError extends Error { constructor(message: string, public status = 500) { super(message); } }

/** Plain-language version of a llama-server error body. */
export function friendlyServerError(status: number, body: string): string {
  if (/context|exceed|too long|n_ctx/i.test(body)) return 'This conversation is too long for the model. Start a new chat or remove the oldest messages.';
  if (/image|mmproj|multimodal/i.test(body)) return 'This model could not read the image. Try a JPEG or PNG under 10 MB.';
  const m = /"message"\s*:\s*"([^"]{1,200})"/.exec(body);
  return m ? m[1] : `The model server answered ${status}.`;
}

/**
 * Stream one chat answer. `send` receives the same events the old runner produced:
 *   status {message}, token {type,text,content}, metrics {...ChatMetrics}, error {message}.
 */
export async function streamServerChat(opts: {
  modelPath: string;
  messages: ChatMsg[];
  image?: string;
  maxTokens?: number;
  /** Optional sampling temperature (0 = deterministic, used for evals). */
  temperature?: number;
  signal?: AbortSignal;
  send: (event: string, data: unknown) => void;
}): Promise<ChatMetrics | null> {
  const { modelPath, send } = opts;
  const id = path.basename(modelPath).replace(/\.gguf$/i, '');
  if (opts.image && !projectorFor(modelPath)) {
    throw new ChatError('This model can’t see images yet. Use “Add vision” on the model (a small download), or pick a model marked as able to see images.', 400);
  }

  const t0 = Date.now();
  const wasRunning = stateOf(id).state === 'running';
  if (!wasRunning) send('status', { message: 'Starting the model…' });
  let lease: { port: number; release: () => void };
  try {
    lease = await acquire(id, modelPath);
  } catch (e) {
    const err = e as Error & { status?: number };
    throw new ChatError(err.message, err.status ?? 503);
  }
  const loadMs = wasRunning ? 0 : Date.now() - t0;

  try {
    const res = await fetch(`http://127.0.0.1:${lease.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: opts.signal,
      body: JSON.stringify({
        model: id,
        messages: buildMessages(opts.messages, opts.image),
        max_tokens: Math.min(Math.max(Number(opts.maxTokens) || 512, 16), 4096),
        stream: true,
        stream_options: { include_usage: true },
        cache_prompt: true,
        ...(typeof opts.temperature === 'number' && Number.isFinite(opts.temperature) ? { temperature: Math.min(Math.max(opts.temperature, 0), 2) } : {}),
        // Answer directly (reasoning models otherwise spend most of the budget thinking before any text appears).
        chat_template_kwargs: { enable_thinking: false },
      }),
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new ChatError(friendlyServerError(res.status, text), res.status === 400 ? 400 : 502);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let timings: Record<string, number> | undefined;
    let ttft = 0;
    let pieces = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let j: Record<string, unknown>;
        try { j = JSON.parse(payload); } catch { continue; }
        if (j.timings) timings = j.timings as Record<string, number>;
        const choice = (j.choices as Array<{ delta?: { content?: string } }> | undefined)?.[0];
        const text = choice?.delta?.content;
        if (text) {
          if (!ttft) ttft = Date.now() - t0;
          pieces++;
          send('token', { type: 'token', text, content: text });
        }
      }
    }
    const metrics = metricsFromTimings(timings, Date.now() - t0, ttft, loadMs, pieces);
    send('metrics', metrics);
    return metrics;
  } finally {
    lease.release();
  }
}
