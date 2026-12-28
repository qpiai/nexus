import { NextRequest } from 'next/server';
import { callGeminiJSON, SchemaType } from '@/lib/engines/gemini';
import type { Schema } from '@/lib/engines/gemini';
import { getUserFromRequest } from '@/lib/auth';
import type { SyntheticDataConfig } from '@/lib/types';
import {
  BATCH_SIZE, MAX_WAIT_MS, MAX_TOTAL_WAIT_MS, avoidList, cleanSample, dedupeKey, describeStop,
  extractArray, friendlyError, isRateLimitMessage, parseWaitMs, type StopReason,
} from '@/lib/synthetic-gen';

export const dynamic = 'force-dynamic';
export const maxDuration = 900;

// Object-rooted (some providers only accept an object at the top of a JSON schema); the reply is unwrapped by extractArray().
const ALPACA_SCHEMA: Schema = {
  type: SchemaType.OBJECT,
  properties: {
    samples: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          instruction: { type: SchemaType.STRING, description: 'The task instruction' },
          input: { type: SchemaType.STRING, description: 'Optional input context (can be empty)' },
          output: { type: SchemaType.STRING, description: 'The expected response' },
        },
        required: ['instruction', 'input', 'output'],
      },
    },
  },
  required: ['samples'],
};

const SHAREGPT_SCHEMA: Schema = {
  type: SchemaType.OBJECT,
  properties: {
    samples: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          conversations: {
            type: SchemaType.ARRAY,
            items: {
              type: SchemaType.OBJECT,
              properties: {
                from: { type: SchemaType.STRING, description: 'Speaker role: human or gpt' },
                value: { type: SchemaType.STRING, description: 'The message content' },
              },
              required: ['from', 'value'],
            },
          },
        },
        required: ['conversations'],
      },
    },
  },
  required: ['samples'],
};

function buildPrompt(config: SyntheticDataConfig, want: number, avoid: string[]): { system: string; user: string } {
  const topic = config.customPrompt || config.topic;
  const avoidText = avoid.length ? `\n\nAlready covered (do NOT repeat or paraphrase these):\n${avoid.map((a) => `- ${a}`).join('\n')}` : '';

  if (config.format === 'alpaca') {
    return {
      system: `You are a synthetic training data generator. Produce high-quality instruction-response pairs in Alpaca format.

Each element must have: instruction, input (empty string "" if not needed), output.
- Instructions should be diverse, specific, actionable
- Outputs should be helpful and complete, but concise (under 150 words)
- Vary complexity across samples
Return a JSON object: {"samples": [ ... ]}.`,
      user: `Topic: ${topic}${avoidText}\n\nGenerate ${want} Alpaca-format samples.`,
    };
  }

  return {
    system: `You are a synthetic training data generator. Produce high-quality multi-turn conversations in ShareGPT format.

Each element must have a "conversations" array with objects containing "from" (either "human" or "gpt") and "value".
- Start with "human", alternate roles
- 2-4 turns per conversation, each message concise
- Vary topics and complexity
Return a JSON object: {"samples": [ ... ]}.`,
    user: `Topic: ${topic}${avoidText}\n\nGenerate ${want} ShareGPT-format conversations.`,
  };
}

/** Sleep that ends early when the caller goes away. */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); }
    signal.addEventListener('abort', done, { once: true });
  });
}

export async function POST(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }

  const body = await req.json().catch(() => ({}));
  const config: SyntheticDataConfig = body.config;
  const existing: unknown[] = Array.isArray(body.existing) ? body.existing.slice(-500) : [];

  if (!config?.topic || !config?.format || !config?.count) {
    return new Response(JSON.stringify({ error: 'Missing config fields: topic, format, count' }), { status: 400 });
  }
  if (config.format !== 'alpaca' && config.format !== 'sharegpt') {
    return new Response(JSON.stringify({ error: 'format must be alpaca or sharegpt' }), { status: 400 });
  }

  const format = config.format;
  const want = Math.min(Math.max(Math.floor(Number(config.count)) || 0, 1), 500);
  const batchSize = BATCH_SIZE[format];
  const schema = format === 'alpaca' ? ALPACA_SCHEMA : SHAREGPT_SCHEMA;
  const maxOutputTokens = format === 'alpaca' ? 2400 : 3000;

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { closed = true; }
      };
      const gone = () => closed || req.signal.aborted;

      const made: Record<string, unknown>[] = [];
      const seen = new Set<string>();
      for (const e of existing) {
        const c = cleanSample(e, format);
        if (c) seen.add(dedupeKey(c, format));
      }
      const context: Record<string, unknown>[] = existing.map((e) => cleanSample(e, format)).filter((c): c is Record<string, unknown> => !!c);

      let reason: StopReason = 'done';
      let detail = '';
      let totalWait = 0;
      let waitedRetries = 0;
      let failStreak = 0;
      let emptyStreak = 0;
      const started = Date.now();

      send('progress', { message: `Generating ${want} samples...`, progress: 0, have: 0, want });

      while (made.length < want) {
        if (gone()) { reason = 'cancelled'; break; }
        const ask = Math.min(batchSize, want - made.length);
        send('progress', { message: `Writing samples ${made.length + 1}–${made.length + ask} of ${want}…`, progress: made.length / want, have: made.length, want });

        const { system, user: userPrompt } = buildPrompt({ ...config, count: ask }, ask, avoidList([...context, ...made], format));

        let raw: unknown;
        try {
          raw = await callGeminiJSON<unknown>(system, userPrompt, schema, { maxOutputTokens, signal: req.signal });
          failStreak = 0;
        } catch (err) {
          if (gone()) { reason = 'cancelled'; break; }
          const msg = (err as Error).message || String(err);
          console.error('[generate-synthetic] batch failed:', msg.slice(0, 400));

          if (isRateLimitMessage(msg)) {
            // Wait exactly as long as the provider says (plus a little), then retry this same batch.
            const hint = parseWaitMs(msg) ?? 20_000;
            const waitMs = hint + 500;
            if (waitMs > MAX_WAIT_MS || totalWait + waitMs > MAX_TOTAL_WAIT_MS || waitedRetries >= 12) {
              reason = 'rate_limit';
              detail = friendlyError(msg);
              break;
            }
            waitedRetries++;
            totalWait += waitMs;
            const until = Date.now() + waitMs;
            while (Date.now() < until && !gone()) {
              const left = Math.ceil((until - Date.now()) / 1000);
              send('progress', {
                message: `Rate limit reached — resuming in ${left}s (${made.length} of ${want} done)`,
                progress: made.length / want, have: made.length, want, waiting: left,
              });
              await sleepAbortable(Math.min(2000, until - Date.now()), req.signal);
            }
            continue;
          }

          failStreak++;
          if (failStreak >= 3) { reason = 'error'; detail = friendlyError(msg); break; }
          send('progress', { message: `That batch failed (${friendlyError(msg)}) — trying again…`, progress: made.length / want, have: made.length, want });
          await sleepAbortable(1500 * failStreak, req.signal);
          continue;
        }

        const arr = extractArray(raw);
        let added = 0;
        for (const item of arr ?? []) {
          if (made.length >= want) break;
          const c = cleanSample(item, format);
          if (!c) continue;
          const key = dedupeKey(c, format);
          if (seen.has(key)) continue;
          seen.add(key);
          made.push(c);
          added++;
          send('sample', { index: made.length - 1, sample: c });
        }

        if (added === 0) {
          emptyStreak++;
          if (emptyStreak >= 3) { reason = 'no_progress'; break; }
        } else {
          emptyStreak = 0;
        }
        send('progress', { message: `Generated ${made.length} of ${want}`, progress: made.length / want, have: made.length, want });
      }

      send('complete', {
        message: describeStop(reason, made.length, want, detail),
        reason,
        total: made.length,
        requested: want,
        partial: made.length < want,
        seconds: Math.round((Date.now() - started) / 1000),
        progress: made.length / want,
      });

      if (!closed) {
        try {
          controller.enqueue(encoder.encode('event: done\ndata: {}\n\n'));
          controller.close();
        } catch { /* already closed */ }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
