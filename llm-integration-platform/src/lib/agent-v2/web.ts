/**
 * Web search and page reading for the agent, through Tavily.
 * The key is read on the server (TAVILY_API_KEY, or the legacy spelling TAVAILY_API_KEY) and is
 * never returned to the browser. Errors are reported, never swallowed into an empty result.
 */

export type WebResult = { ok: true; data: unknown } | { ok: false; error: string };

const TAVILY = 'https://api.tavily.com';
const MAX_SNIPPET = 500;
const MAX_PAGE = 8000;

export function tavilyKey(): string | null {
  const k = (process.env.TAVILY_API_KEY || process.env.TAVAILY_API_KEY || '').trim();
  return k || null;
}

/** Only public http(s) URLs. Blocks localhost and private or link-local addresses (SSRF guard). */
export function checkPublicUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return 'not a valid URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'only http and https URLs are allowed';
  const host = u.hostname.toLowerCase();
  const privateHost =
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
    /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '0.0.0.0' || host === '[::1]' || host.startsWith('[fc') || host.startsWith('[fd') || host.startsWith('[fe80');
  if (privateHost) return 'private or local addresses are not allowed';
  return null;
}

async function post(path: string, body: unknown, fetchFn: typeof fetch): Promise<WebResult> {
  const key = tavilyKey();
  if (!key) return { ok: false, error: 'Web search is not configured (TAVILY_API_KEY is not set on the server).' };
  let res: Response;
  try {
    res = await fetchFn(`${TAVILY}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key, ...(body as object) }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    return { ok: false, error: `Tavily unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data && typeof data === 'object' && 'detail' in data ? JSON.stringify((data as { detail: unknown }).detail) : `HTTP ${res.status}`;
    return { ok: false, error: `Tavily error: ${msg.slice(0, 300)}` };
  }
  return { ok: true, data };
}

export async function webSearch(query: string, maxResults: number, fetchFn: typeof fetch = fetch): Promise<WebResult> {
  const r = await post('/search', { query, max_results: Math.min(8, Math.max(1, maxResults)), search_depth: 'basic' }, fetchFn);
  if (!r.ok) return r;
  const results = ((r.data as { results?: { title?: string; url?: string; content?: string }[] }).results ?? []).map(x => ({
    title: x.title ?? '', url: x.url ?? '', snippet: (x.content ?? '').slice(0, MAX_SNIPPET),
  }));
  return { ok: true, data: { query, results, note: 'Search snippets are leads, not verified evidence. Use read_web_source before citing.' } };
}

export async function readWebSource(url: string, fetchFn: typeof fetch = fetch): Promise<WebResult> {
  const blocked = checkPublicUrl(url);
  if (blocked) return { ok: false, error: blocked };
  const r = await post('/extract', { urls: [url] }, fetchFn);
  if (!r.ok) return r;
  const first = ((r.data as { results?: { url?: string; raw_content?: string }[] }).results ?? [])[0];
  if (!first) return { ok: false, error: 'No readable content was returned for this URL.' };
  return { ok: true, data: { url: first.url ?? url, content: (first.raw_content ?? '').slice(0, MAX_PAGE), truncated: (first.raw_content ?? '').length > MAX_PAGE } };
}
