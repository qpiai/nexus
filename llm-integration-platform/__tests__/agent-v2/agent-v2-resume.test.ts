/**
 * @jest-environment node
 */
import { advance, newLoopState, ModelFn, TurnOptions } from '@/lib/agent-v2/loop';
import { TOOLS, ToolContext } from '@/lib/agent-v2/registry';

function fakeFetch(calls: string[]): ToolContext {
  return {
    baseUrl: 'http://t',
    fetchImpl: (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch,
  };
}

/** Fresh per call: first turn asks for a mutation then a read; afterwards it answers. */
function makeModel(): ModelFn {
  let n = 0;
  return async ({ messages }) => {
    n++;
    if (n === 1) return { text: '', toolCalls: [{ id: 'm1', name: 'stop_quantize', args: {} }, { id: 'r1', name: 'list_models', args: {} }] };
    const last = messages[messages.length - 1];
    return { text: `final after ${last.role}`, toolCalls: [] };
  };
}

/** One model per test, shared by the first call and the resume (as in production). */
function opts(calls: string[], model: ModelFn = makeModel()): TurnOptions {
  return { system: 's', mode: 'ask', model, ctx: fakeFetch(calls) };
}

describe('pausable approvals', () => {
  it('pauses on a mutation and does not run it before a decision', async () => {
    const calls: string[] = [];
    const r = await advance(newLoopState('stop it', []), opts(calls));
    expect(r.stopReason).toBe('awaiting_approval');
    expect(r.pending?.tool).toBe('stop_quantize');
    expect(calls).toEqual([]);
  });

  it('runs the approved mutation, then the remaining queued read, then answers', async () => {
    const calls: string[] = [];
    const m = makeModel();
    const paused = await advance(newLoopState('stop it', []), opts(calls, m));
    // the state must survive JSON round-trip (it is stored in the ledger between requests)
    const restored = JSON.parse(JSON.stringify(paused.state));
    const done = await advance(restored, opts(calls, m), true);
    expect(calls).toEqual(['POST /api/quantization/stop', 'GET /api/chat/models']);
    expect(done.stopReason).toBe('answered');
    expect(done.text).toBe('final after tool');
    expect(done.mutations).toBe(1);
  });

  it('declining does not run the mutation and the turn still completes', async () => {
    const calls: string[] = [];
    const m = makeModel();
    const paused = await advance(newLoopState('stop it', []), opts(calls, m));
    const done = await advance(JSON.parse(JSON.stringify(paused.state)), opts(calls, m), false);
    expect(calls).toEqual(['GET /api/chat/models']);
    expect(done.events.some(e => e.type === 'approval' && e.approved === false)).toBe(true);
    expect(done.stopReason).toBe('answered');
  });

  it('an approve callback decides synchronously without pausing', async () => {
    const calls: string[] = [];
    const r = await advance(newLoopState('stop it', []), { ...opts(calls), approve: async () => true });
    expect(r.stopReason).toBe('answered');
    expect(calls).toContain('POST /api/quantization/stop');
  });
});

void TOOLS;
