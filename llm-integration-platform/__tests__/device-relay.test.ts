/** @jest-environment node */
import { aggregateSSE } from '@/lib/gateway-normalize';
import { deviceNext, createRelay, pushChunks, relayCollectText, relayStream, cancelRelay, sharedModel, parseDeviceModel, modelIdFor } from '@/lib/device-relay';

const sse = (t: string) => `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: t }, finish_reason: null }] })}\n\n`;

describe('device relay', () => {
  it('ids round-trip', () => {
    expect(parseDeviceModel(modelIdFor('LFM2.5-350M-Q4_K_M', 'abc123'))).toEqual({ model: 'LFM2.5-350M-Q4_K_M', deviceId: 'abc123' });
    expect(parseDeviceModel('plain')).toBeNull();
  });
  it('refuses when no device is sharing', () => {
    expect(() => createRelay('nobody', 'u', { messages: [] })).toThrow(/offline|not sharing/);
  });
  it('delivers a request to a polling device and collects the streamed answer', async () => {
    const poll = deviceNext('devA', 'm', 2000);                      // device starts waiting
    expect(sharedModel('devA')).toBe('m');
    const it = createRelay('devA', 'u', { messages: [{ role: 'user', content: 'hi' }] });
    const got = await poll; expect(got?.id).toBe(it.id);
    const collect = relayCollectText(it).then((r) => (r.ok ? { ok: true as const, json: aggregateSSE(r.text, it.id, 'm@devA') } : r));
    pushChunks(it.id, 'devA', { chunks: [sse('Hel')] });
    pushChunks(it.id, 'devA', { chunks: [sse('lo'), `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\n`, 'data: [DONE]\n\n'], done: true });
    const r = await collect;
    expect(r.ok && (r.json.choices as { message: { content: string } }[])[0].message.content).toBe('Hello');
    expect(r.ok && (r.json.usage as { completion_tokens: number }).completion_tokens).toBe(2);
  });
  it('streams chunks as they arrive and signals cancel to the device when the caller leaves', async () => {
    void deviceNext('devB', 'm', 50);
    const it = createRelay('devB', 'u', { messages: [{ role: 'user', content: 'x' }] });
    await deviceNext('devB', 'm', 50);
    let ended = false; const rs = relayStream(it, () => { ended = true; }); const rd = rs.getReader();
    pushChunks(it.id, 'devB', { chunks: [sse('a')] });
    const first = await rd.read(); expect(new TextDecoder().decode(first.value)).toContain('"a"');
    await rd.cancel();
    expect(ended).toBe(true);
    expect(pushChunks(it.id, 'devB', { chunks: [sse('b')] }).cancel).toBe(true);
  });
  it('a device cannot write to another device\'s request', async () => {
    void deviceNext('devC', 'm', 50);
    const it = createRelay('devC', 'u', { messages: [{ role: 'user', content: 'x' }] });
    expect(pushChunks(it.id, 'devOther', { chunks: ['x'] }).ok).toBe(false);
    cancelRelay(it);
  });
  it('reports a device error before any output', async () => {
    void deviceNext('devD', 'm', 50);
    const it = createRelay('devD', 'u', { messages: [{ role: 'user', content: 'x' }] });
    pushChunks(it.id, 'devD', { chunks: [], done: true, error: 'Local model error: boom', status: 502 });
    const r = await relayCollectText(it);
    expect(r).toMatchObject({ ok: false, status: 502 });
  });
});
