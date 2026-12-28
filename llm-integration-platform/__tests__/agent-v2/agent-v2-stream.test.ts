/**
 * @jest-environment node
 */
import { advance, newLoopState, ModelFn, TurnEvent } from '@/lib/agent-v2/loop';
import { ToolContext } from '@/lib/agent-v2/registry';

const ctx: ToolContext = { baseUrl: 'http://t', fetchImpl: (async () => new Response('{"models":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch };

describe('streaming and stop', () => {
  it('streams every trace event to onEvent in order', async () => {
    let n = 0;
    const model: ModelFn = async () => (++n === 1
      ? { text: '', toolCalls: [{ id: 'a', name: 'list_models', args: {} }] }
      : { text: 'done', toolCalls: [] });
    const seen: TurnEvent[] = [];
    const r = await advance(newLoopState('hi', []), { system: 's', mode: 'ask', model, ctx, onEvent: e => seen.push(e) });
    expect(r.stopReason).toBe('answered');
    expect(seen.map(e => e.type)).toEqual(r.events.map(e => e.type));
  });

  it('forwards streamed text chunks to onText', async () => {
    const model: ModelFn = async ({ onText }) => { onText?.('Hel'); onText?.('lo'); return { text: 'Hello', toolCalls: [] }; };
    const chunks: string[] = [];
    await advance(newLoopState('hi', []), { system: 's', mode: 'ask', model, ctx, onText: c => chunks.push(c) });
    expect(chunks.join('')).toBe('Hello');
  });

  it('stops before the next model step when the user presses Stop', async () => {
    const ac = new AbortController();
    let calls = 0;
    const model: ModelFn = async () => {
      calls++;
      ac.abort(); // user presses Stop while the model is working
      return { text: '', toolCalls: [{ id: 'a', name: 'list_models', args: {} }] };
    };
    const r = await advance(newLoopState('hi', []), { system: 's', mode: 'ask', model, ctx, signal: ac.signal });
    expect(r.stopReason).toBe('cancelled');
    expect(calls).toBe(1);
    expect(r.events.some(e => e.type === 'cancelled')).toBe(true);
  });

  it('treats an aborted model call as a stop, not an error', async () => {
    const ac = new AbortController();
    const model: ModelFn = async () => { ac.abort(); throw new Error('AbortError: aborted'); };
    const r = await advance(newLoopState('hi', []), { system: 's', mode: 'ask', model, ctx, signal: ac.signal });
    expect(r.stopReason).toBe('cancelled');
  });
});
