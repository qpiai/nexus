/**
 * Helpers for the synthetic-data generator (kept free of I/O so they can be unit tested).
 *
 * Why this exists: asking a free-tier provider for "exactly 25 samples" as 3 back-to-back requests hits the
 * per-minute token limit after about 13 samples, and a model that returns 7 of the 10 it was asked for left the
 * run permanently short. The generator now (1) asks for small batches, (2) keeps going until the target is met,
 * (3) waits out a rate limit using the wait the provider reports, and (4) if it must stop, keeps what it has and
 * says why.
 */

export type SyntheticFormat = 'alpaca' | 'sharegpt';
export type StopReason = 'done' | 'rate_limit' | 'error' | 'no_progress' | 'cancelled';

export const BATCH_SIZE: Record<SyntheticFormat, number> = { alpaca: 5, sharegpt: 3 };
/** Longest single wait we do for a provider's rate limit; a longer one ends the run with what we have. */
export const MAX_WAIT_MS = 45_000;
/** Total time spent waiting on rate limits in one run before we stop and keep what we have. */
export const MAX_TOTAL_WAIT_MS = 4 * 60_000;

export function isRateLimitMessage(msg: string): boolean {
  return /rate limit|429|too many requests|quota|tokens per minute|requests per minute|try again in/i.test(msg);
}

/** Smallest "try again in …" hint in a message ("4.08s", "150ms", "1m2.5s"), in ms; undefined if none. */
export function parseWaitMs(msg: string): number | undefined {
  const hints: number[] = [];
  const re = /try again in\s+((?:\d+(?:\.\d+)?m(?!s))?\s*(?:\d+(?:\.\d+)?(?:ms|s))?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(msg))) {
    const t = m[1].trim();
    if (!t) continue;
    let ms = 0;
    let rest = t;
    const milli = /(\d+(?:\.\d+)?)ms/.exec(rest);
    if (milli) { ms += Number(milli[1]); rest = rest.replace(milli[0], ''); }
    const min = /(\d+(?:\.\d+)?)m/.exec(rest);
    if (min) { ms += Number(min[1]) * 60_000; rest = rest.replace(min[0], ''); }
    const sec = /(\d+(?:\.\d+)?)s/.exec(rest);
    if (sec) ms += Number(sec[1]) * 1000;
    if (ms > 0) hints.push(ms);
  }
  return hints.length ? Math.min(...hints) : undefined;
}

/** A short, plain-language reason for a failure, with provider ids and account numbers removed. */
export function friendlyError(msg: string): string {
  if (isRateLimitMessage(msg)) return 'the AI provider is rate limiting requests (free-tier limit)';
  if (/timed? ?out|aborted/i.test(msg)) return 'the AI provider took too long to answer';
  if (/api key|unauthori[sz]ed|401|403|invalid.*key/i.test(msg)) return 'the AI provider rejected the API key';
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|network/i.test(msg)) return 'could not reach the AI provider';
  return msg.replace(/org_[A-Za-z0-9]+/g, 'org').slice(0, 160);
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** The model may return a bare array or an object wrapping one ({samples:[…]}); accept both. */
export function extractArray(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (isObj(parsed)) {
    for (const key of ['samples', 'data', 'items', 'examples', 'conversations_list']) {
      if (Array.isArray(parsed[key])) return parsed[key] as unknown[];
    }
    const arrays = Object.values(parsed).filter(Array.isArray);
    if (arrays.length === 1) return arrays[0] as unknown[];
  }
  return null;
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Returns a cleaned sample, or null if it is unusable. */
export function cleanSample(item: unknown, format: SyntheticFormat): Obj | null {
  if (!isObj(item)) return null;
  if (format === 'alpaca') {
    const instruction = str(item.instruction), output = str(item.output);
    if (instruction.length < 3 || output.length < 2) return null;
    return { instruction, input: str(item.input), output };
  }
  if (!Array.isArray(item.conversations)) return null;
  const turns = item.conversations
    .filter(isObj)
    .map((t) => ({ from: str(t.from).toLowerCase() === 'human' || str(t.from).toLowerCase() === 'user' ? 'human' : 'gpt', value: str(t.value) }))
    .filter((t) => t.value.length > 0);
  if (turns.length < 2 || turns[0].from !== 'human') return null;
  return { conversations: turns };
}

/** Key used to drop repeated samples across batches. */
export function dedupeKey(sample: Obj, format: SyntheticFormat): string {
  const text = format === 'alpaca'
    ? `${sample.instruction}|${sample.input ?? ''}`
    : String(((sample.conversations as Obj[])?.[0] as Obj)?.value ?? '');
  return text.toLowerCase().replace(/\W+/g, ' ').trim().slice(0, 200);
}

/** First words of what we already have, so the next batch is told to cover something different. */
export function avoidList(samples: Obj[], format: SyntheticFormat, max = 10): string[] {
  return samples.slice(-max).map((s) => {
    const t = format === 'alpaca' ? String(s.instruction) : String(((s.conversations as Obj[])[0] as Obj).value);
    return t.replace(/\s+/g, ' ').slice(0, 70);
  });
}

export function describeStop(reason: StopReason, have: number, want: number, detail?: string): string {
  if (reason === 'done') return `Generated ${have} samples`;
  const base = `Stopped at ${have} of ${want}`;
  if (reason === 'rate_limit') return `${base}: the AI provider's free rate limit was reached. Your ${have} samples are kept. Wait a minute and press "Generate more" to add the rest.`;
  if (reason === 'cancelled') return `${base}: stopped. Your ${have} samples are kept.`;
  if (reason === 'no_progress') return `${base}: the AI kept returning unusable or repeated samples. Your ${have} samples are kept — try a more specific topic.`;
  return `${base}: ${detail || 'the AI provider returned an error'}. Your ${have} samples are kept.`;
}
