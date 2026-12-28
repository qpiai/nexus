/**
 * Makes chat requests from different OpenAI-style clients (OpenAI SDKs, OpenClaw, LangChain, Open WebUI,
 * Continue, n8n…) acceptable to llama.cpp, without changing what they mean:
 *  - unknown fields are dropped (never an error), known ones are bounded;
 *  - "developer" role -> "system"; several leading system messages are merged (many chat templates allow one);
 *  - text-only content-part arrays -> plain strings (image parts are kept);
 *  - max_completion_tokens -> max_tokens; n must be 1.
 */
export const GATEWAY_LIMITS = {
  maxTokens: Number(process.env.GATEWAY_MAX_TOKENS) || 4096,
  maxMessages: 500,
  maxChars: 2_000_000,
  maxTools: 128,
};

const PASS = ['temperature', 'top_p', 'top_k', 'min_p', 'stop', 'seed', 'presence_penalty', 'frequency_penalty', 'repeat_penalty',
  'response_format', 'tools', 'tool_choice', 'parallel_tool_calls', 'logit_bias', 'logprobs', 'top_logprobs'];

type Msg = { role?: unknown; content?: unknown; [k: string]: unknown };

function flattenContent(c: unknown): unknown {
  if (!Array.isArray(c)) return c;
  const parts = c as { type?: string; text?: string }[];
  if (parts.every((p) => p && (p.type === 'text' || p.type === 'input_text') && typeof p.text === 'string')) return parts.map((p) => p.text).join('\n');
  return parts.map((p) => (p && p.type === 'input_text' ? { type: 'text', text: p.text } : p));
}

export type Normalized = { ok: true; body: Record<string, unknown>; stream: boolean } | { ok: false; status: number; message: string; code: string };

export function normalizeChatRequest(raw: unknown, maxTokensCap = GATEWAY_LIMITS.maxTokens): Normalized {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, status: 400, message: 'Body must be a JSON object', code: 'invalid_body' };
  const b = raw as Record<string, unknown>;
  if (typeof b.model !== 'string' || !b.model) return { ok: false, status: 400, message: '"model" is required', code: 'missing_model' };
  if (!Array.isArray(b.messages) || b.messages.length === 0) return { ok: false, status: 400, message: '"messages" must be a non-empty array', code: 'invalid_messages' };
  if (b.messages.length > GATEWAY_LIMITS.maxMessages) return { ok: false, status: 400, message: `Too many messages (max ${GATEWAY_LIMITS.maxMessages})`, code: 'invalid_messages' };
  if (b.n !== undefined && b.n !== null && Number(b.n) !== 1) return { ok: false, status: 400, message: 'Only n=1 is supported', code: 'unsupported_n' };
  if (Array.isArray(b.tools) && b.tools.length > GATEWAY_LIMITS.maxTools) return { ok: false, status: 400, message: `Too many tools (max ${GATEWAY_LIMITS.maxTools})`, code: 'too_many_tools' };

  const msgs: Msg[] = [];
  for (const m0 of b.messages as unknown[]) {
    if (!m0 || typeof m0 !== 'object') return { ok: false, status: 400, message: 'Each message must be an object', code: 'invalid_messages' };
    const m = { ...(m0 as Msg) };
    if (m.role === 'developer') m.role = 'system';
    if (!['system', 'user', 'assistant', 'tool'].includes(String(m.role))) return { ok: false, status: 400, message: `Unsupported role "${String(m.role)}"`, code: 'invalid_role' };
    m.content = flattenContent(m.content);
    if (m.content === undefined && m.role !== 'assistant') m.content = '';
    msgs.push(m);
  }
  // Merge consecutive system messages at the start into one.
  let lead = 0; while (lead < msgs.length && msgs[lead].role === 'system') lead++;
  if (lead > 1) {
    const text = msgs.slice(0, lead).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n\n');
    msgs.splice(0, lead, { role: 'system', content: text });
  }
  const body: Record<string, unknown> = { model: b.model, messages: msgs };
  for (const k of PASS) if (b[k] !== undefined && b[k] !== null) body[k] = b[k];
  const want = b.max_tokens ?? b.max_completion_tokens;
  body.max_tokens = Math.max(1, Math.min(maxTokensCap, Math.floor(Number(want) || Math.min(1024, maxTokensCap))));
  if (JSON.stringify(body).length > GATEWAY_LIMITS.maxChars) return { ok: false, status: 413, message: 'Request is too large', code: 'context_length_exceeded' };
  const stream = b.stream === true;
  if (stream) { body.stream = true; body.stream_options = { include_usage: true }; }
  return { ok: true, body, stream };
}

/** Rebuild one chat.completion from streamed SSE text (content, tool calls, finish reason, usage). */
export function aggregateSSE(text: string, fallbackId: string, model: string): Record<string, unknown> {
  let content = ''; let reasoning = ''; let finish: string | null = null; let usage: unknown; let id = fallbackId;
  const calls: { id?: string; type: string; function: { name: string; arguments: string } }[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ') || line.includes('[DONE]')) continue;
    let j: Record<string, unknown>;
    try { j = JSON.parse(line.slice(6)); } catch { continue; }
    if (typeof j.id === 'string') id = j.id;
    if (j.usage) usage = j.usage;
    const ch = (j.choices as { delta?: Record<string, unknown>; finish_reason?: string }[] | undefined)?.[0];
    if (!ch) continue;
    const d = ch.delta ?? {};
    if (typeof d.content === 'string') content += d.content;
    if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
    for (const tc of (d.tool_calls as { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }[] | undefined) ?? []) {
      const i = tc.index ?? calls.length;
      calls[i] = calls[i] ?? { type: 'function', function: { name: '', arguments: '' } };
      if (tc.id) calls[i].id = tc.id;
      if (tc.function?.name) calls[i].function.name += tc.function.name;
      if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
    }
    if (ch.finish_reason) finish = ch.finish_reason;
  }
  const message: Record<string, unknown> = { role: 'assistant', content: calls.length && !content ? null : content };
  if (reasoning) message.reasoning_content = reasoning;
  if (calls.length) message.tool_calls = calls.filter(Boolean);
  return { id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message, finish_reason: finish ?? (calls.length ? 'tool_calls' : 'stop') }], ...(usage ? { usage } : {}) };
}

/** CORS for browser-based clients: keys travel in the Authorization header, never cookies. */
export const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Api-Key, OpenAI-Organization, OpenAI-Project, X-Stainless-Lang, X-Stainless-Package-Version, X-Stainless-OS, X-Stainless-Arch, X-Stainless-Runtime, X-Stainless-Runtime-Version, X-Stainless-Retry-Count, X-Stainless-Timeout',
  'Access-Control-Max-Age': '86400',
};
