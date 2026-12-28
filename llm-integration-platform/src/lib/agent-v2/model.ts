/**
 * Adapter between the agent-v2 transcript (Msg[]) and the Vercel AI SDK message format.
 * Only this file knows the SDK's message shapes; loop.ts stays provider-neutral.
 */

import { jsonSchema, tool } from 'ai';
import type { ModelMessage, ToolSet } from 'ai';
import { callLLMWithTools, callLLMWithToolsStream } from '../engines/llm';
import type { ModelFn, Msg } from './loop';
import type { ToolSpec } from './registry';

export function toCoreMessages(messages: Msg[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue; // system text is passed separately
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      const parts: Array<{ type: 'text'; text: string } | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown }> = [];
      if (m.content) parts.push({ type: 'text', text: m.content });
      for (const c of m.toolCalls ?? []) {
        parts.push({ type: 'tool-call', toolCallId: c.id, toolName: c.name, input: c.args });
      }
      out.push({ role: 'assistant', content: parts.length ? parts : '' } as ModelMessage);
    } else {
      out.push({
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: m.toolCallId, toolName: m.toolName, output: { type: 'text', value: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) } }],
      });
    }
  }
  return out;
}

function toToolSet(tools: ToolSpec[]): ToolSet {
  const set: ToolSet = {};
  for (const t of tools) {
    set[t.name] = tool({
      description: t.description,
      inputSchema: jsonSchema(t.input as unknown as Parameters<typeof jsonSchema>[0]),
    });
  }
  return set;
}

/** The live model for agent-v2, using the provider configured in LLM_PROVIDER / LLM_MODEL. Streams text when onText is given. */
export const aiModel: ModelFn = async ({ system, messages, tools, onText, signal }) => {
  const core = toCoreMessages(messages);
  const toolSet = toToolSet(tools);
  const res = onText || signal
    ? await callLLMWithToolsStream(system, core, toolSet, { signal, onText })
    : await callLLMWithTools(system, core, toolSet);
  return {
    text: res.text,
    toolCalls: res.toolCalls.map(c => ({ id: c.toolCallId, name: c.toolName, args: c.args })),
  };
};
