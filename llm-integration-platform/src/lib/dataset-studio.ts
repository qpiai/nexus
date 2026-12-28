/** Small pure helpers for the Dataset Studio and the training log stream (unit tested). */

/**
 * Incremental Server-Sent-Events parser. Unlike reading line by line, it keeps an event's `event:` and `data:`
 * lines together even when a network chunk ends between them (common through tunnels and proxies), and it skips
 * `:` comment lines (heartbeats).
 */
export function createSSEParser(onEvent: (event: string, data: unknown) => void) {
  let buf = '';
  const block = (text: string) => {
    let event = 'message';
    const data: string[] = [];
    for (const line of text.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!data.length) return;
    const raw = data.join('\n');
    try { onEvent(event, JSON.parse(raw)); } catch { /* not JSON: ignore */ }
  };
  return {
    push(chunk: string) {
      buf = (buf + chunk).replace(/\r\n/g, '\n');
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const b = buf.slice(0, i);
        buf = buf.slice(i + 2);
        block(b);
      }
    },
    end() { if (buf.trim()) block(buf); buf = ''; },
  };
}

type Obj = Record<string, unknown>;

export type StudioFormat = 'alpaca' | 'sharegpt';

/** One-line preview of a sample for the list. */
export function previewText(sample: Obj, format: StudioFormat): string {
  const t = format === 'alpaca'
    ? String(sample.instruction ?? '')
    : String(((sample.conversations as Obj[] | undefined)?.[0] as Obj | undefined)?.value ?? '');
  return t.replace(/\s+/g, ' ').trim();
}

export function answerText(sample: Obj, format: StudioFormat): string {
  if (format === 'alpaca') return String(sample.output ?? '');
  const c = (sample.conversations as Obj[] | undefined) ?? [];
  return String(c.filter((t) => t.from === 'gpt').map((t) => t.value).join(' '));
}

/** Plain-language warnings about a sample that may train badly. */
export function sampleIssues(sample: Obj, format: StudioFormat): string[] {
  const out: string[] = [];
  if (!previewText(sample, format)) out.push('The question is empty');
  const a = answerText(sample, format).trim();
  if (!a) out.push('The answer is empty');
  else if (a.length < 20) out.push('The answer is very short');
  if (format === 'sharegpt') {
    const c = (sample.conversations as Obj[] | undefined) ?? [];
    if (c.length < 2) out.push('Needs at least one question and one answer');
    if (c[0] && c[0].from !== 'human') out.push('Should start with the human');
  }
  return out;
}

export interface StudioStats { total: number; flagged: number; avgWords: number }
export function datasetStats(samples: Obj[], format: StudioFormat): StudioStats {
  let words = 0, flagged = 0;
  for (const s of samples) {
    words += (previewText(s, format) + ' ' + answerText(s, format)).split(/\s+/).filter(Boolean).length;
    if (sampleIssues(s, format).length) flagged++;
  }
  return { total: samples.length, flagged, avgWords: samples.length ? Math.round(words / samples.length) : 0 };
}

/** Rough time for a run so people know what to expect. Free AI plans pause when they hit their limit. */
export function estimateSeconds(count: number, format: StudioFormat): number {
  return Math.round(count * (format === 'alpaca' ? 0.65 : 1.2));
}
export function humanDuration(sec: number): string {
  if (sec < 45) return `about ${Math.max(5, Math.round(sec / 5) * 5)} seconds`;
  const m = Math.round(sec / 60);
  return m <= 1 ? 'about a minute' : `about ${m} minutes`;
}

/** Remove the given indexes and return the new list plus where the cursor should land. */
export function removeIndexes<T>(items: T[], remove: Set<number>, active: number): { items: T[]; active: number } {
  const next = items.filter((_, i) => !remove.has(i));
  const before = Array.from(remove).filter((i) => i < active).length;
  return { items: next, active: Math.max(0, Math.min(next.length - 1, active - before)) };
}

// ---- draft protection: an unsaved dataset survives a failed save, a reload or a server restart ----
export const DRAFT_KEY = 'nexus-synthetic-draft';
export interface Draft { format: StudioFormat; name: string; samples: Obj[]; at: number }

export function saveDraft(d: Draft, storage: Pick<Storage, 'setItem'> | undefined = safeStorage()): void {
  try { storage?.setItem(DRAFT_KEY, JSON.stringify(d)); } catch { /* quota or blocked: ignore */ }
}
export function loadDraft(storage: Pick<Storage, 'getItem'> | undefined = safeStorage()): Draft | null {
  try {
    const raw = storage?.getItem(DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as Draft;
    if (!d || !Array.isArray(d.samples) || d.samples.length === 0 || (d.format !== 'alpaca' && d.format !== 'sharegpt')) return null;
    return d;
  } catch { return null; }
}
export function clearDraft(storage: Pick<Storage, 'removeItem'> | undefined = safeStorage()): void {
  try { storage?.removeItem(DRAFT_KEY); } catch { /* ignore */ }
}
function safeStorage(): Storage | undefined {
  try { return typeof window !== 'undefined' ? window.localStorage : undefined; } catch { return undefined; }
}

/** POST with a few quiet retries for the cases where the server is briefly restarting or unreachable. */
export async function postJSONWithRetry(url: string, body: unknown, tries = 3, delayMs = 900): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (res.status < 500 && res.status !== 404) return res;
      last = new Error(`Server answered ${res.status}`);
    } catch (e) { last = e; }
    if (i < tries - 1) await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
  }
  throw last instanceof Error ? last : new Error('Could not reach the server');
}
