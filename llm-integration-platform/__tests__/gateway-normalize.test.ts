import { normalizeChatRequest, aggregateSSE } from '@/lib/gateway-normalize';

const base = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };

describe('normalizeChatRequest', () => {
  it('drops unknown fields and bounds max_tokens', () => {
    const r = normalizeChatRequest({ ...base, store: true, metadata: { a: 1 }, user: 'u', prompt_cache_key: 'k', max_completion_tokens: 999999 });
    expect(r.ok && r.body).toMatchObject({ model: 'm', max_tokens: 4096 });
    expect(r.ok && 'store' in r.body).toBe(false);
  });
  it('maps developer to system, merges leading system messages, flattens text parts', () => {
    const r = normalizeChatRequest({ model: 'm', messages: [
      { role: 'developer', content: 'A' }, { role: 'system', content: [{ type: 'text', text: 'B' }] },
      { role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'text', text: 'y' }] }] });
    expect(r.ok && r.body.messages).toEqual([{ role: 'system', content: 'A\n\nB' }, { role: 'user', content: 'x\ny' }]);
  });
  it('keeps image parts, tool messages and tool definitions', () => {
    const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }];
    const r = normalizeChatRequest({ model: 'm', tools, tool_choice: 'auto', parallel_tool_calls: false, messages: [
      { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'data:x' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'ok' }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((r.body.messages as { content: unknown }[])[0].content).toHaveLength(2);
    expect(r.body.tools).toEqual(tools); expect(r.body.parallel_tool_calls).toBe(false);
    expect((r.body.messages as { content: unknown }[])[1].content).toBeNull();
  });
  it('streams with usage', () => {
    const r = normalizeChatRequest({ ...base, stream: true });
    expect(r.ok && r.body.stream_options).toEqual({ include_usage: true });
  });
  it('rejects what it cannot serve, with a code', () => {
    expect(normalizeChatRequest(null)).toMatchObject({ ok: false, code: 'invalid_body' });
    expect(normalizeChatRequest({ messages: [] })).toMatchObject({ ok: false, code: 'missing_model' });
    expect(normalizeChatRequest({ model: 'm', messages: [] })).toMatchObject({ ok: false, code: 'invalid_messages' });
    expect(normalizeChatRequest({ ...base, n: 2 })).toMatchObject({ ok: false, code: 'unsupported_n' });
    expect(normalizeChatRequest({ model: 'm', messages: [{ role: 'wizard', content: 'x' }] })).toMatchObject({ ok: false, code: 'invalid_role' });
    expect(normalizeChatRequest({ model: 'm', messages: ['x'] })).toMatchObject({ ok: false });
  });
});

describe('aggregateSSE', () => {
  it('rebuilds content, tool calls and usage from a stream', () => {
    const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    const text = ev({ id: 'c', choices: [{ delta: { role: 'assistant' } }] })
      + ev({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'get_', arguments: '{"a"' } }] } }] })
      + ev({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'time', arguments: ':1}' } }] } }] })
      + ev({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 7 } }) + 'data: [DONE]\n\n';
    const j = aggregateSSE(text, 'x', 'm') as { id: string; choices: { message: { content: unknown; tool_calls: { function: { name: string; arguments: string } }[] }; finish_reason: string }[]; usage: { completion_tokens: number } };
    expect(j.id).toBe('c');
    expect(j.choices[0].message.content).toBeNull();
    expect(j.choices[0].message.tool_calls[0].function).toEqual({ name: 'get_time', arguments: '{"a":1}' });
    expect(j.choices[0].finish_reason).toBe('tool_calls');
    expect(j.usage.completion_tokens).toBe(7);
  });
});
