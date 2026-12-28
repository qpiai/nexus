/**
 * @jest-environment node
 */
import { toCoreMessages } from '@/lib/agent-v2/model';
import { Msg } from '@/lib/agent-v2/loop';

describe('toCoreMessages', () => {
  it('drops system text, keeps user text, and maps tool calls and results to SDK parts', () => {
    const msgs: Msg[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'list models' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'list_models', args: {} }] },
      { role: 'tool', toolCallId: 'c1', toolName: 'list_models', content: '{"ok":true}' },
    ];
    const out = toCoreMessages(msgs) as Array<{ role: string; content: unknown }>;
    expect(out.map(m => m.role)).toEqual(['user', 'assistant', 'tool']);
    // AI SDK 7 part shapes: tool-call `input`, tool-result `output: { type, value }`
    expect(out[1].content).toEqual([{ type: 'tool-call', toolCallId: 'c1', toolName: 'list_models', input: {} }]);
    expect(out[2].content).toEqual([{ type: 'tool-result', toolCallId: 'c1', toolName: 'list_models', output: { type: 'text', value: '{"ok":true}' } }]);
  });
});
