/**
 * The designer: a large model (the first working provider in the Nexus LLM chain) that writes and revises an app design,
 * writes its tests, and answers as the app while the design is being refined. Nothing here trains a model.
 */
import { callLLM, resolveChain } from '@/lib/engines/llm';
import { appInstructions, extractJson, normalizeSpec, validateSpec, lintSpec, outputKeys, diffSpecs, type Spec, type Change, type Warning } from './spec';
import type { TestCase, ChatMsg } from './store';

export function designerLabel(): string { try { return resolveChain()[0]?.id || 'none'; } catch { return 'none'; } }

const GUIDE = `You design small on-device AI apps. An app reads one short input text and answers with one JSON object. You write the design as JSON.
Choose "kind":
 - "tool_call": the app picks one tool and fills its arguments. Give "tools":[{"name","description","args":{argName:{"type":"choice"|"text"|"int"|"time"|"date"|"money", ...}}}], "none_share":0.1 and "none_examples":[8 off-topic requests].
 - "classify": the app makes several decisions. Give "fields":{name:{"type":"choice","values":[...],"help":{value:"one sentence naming the observable cue in the message that justifies this value; values must not overlap"}}}. Never repeat the label as its own definition; describe what in the message shows it. Also give "cue_rule": one sentence telling a writer to state the cue plainly in the message.
 - "extract": the app copies facts from messy text. Give "fields":{name:{"type":"choice"|"text"|"int"|"date"|"money", ...}}.
Argument types: choice needs "values" (list of strings; use "yes"/"no", never true/false). text needs "pool" (15-20 realistic short values). int needs "min","max". time is HH:MM. date needs "from","to" as YYYY-MM-DD. money needs "min","max".
Also give: "id" (snake_case), "title", "description" (one sentence), "clients" (subset of web, android, desktop), "system" (one paragraph telling the model to reply with exactly one JSON object and NAMING EVERY OUTPUT KEY).
For classify, put the main decision first and keep 2-4 fields with 2-5 values each. Prefer rules a reader can check from the message alone.`;

const TESTS_RULE = `Also write 20 tests: realistic inputs a user would type, covering every possible answer of every output at least once, some tricky near-misses, and (for tool_call) 2-3 off-topic inputs. Each test is {"input": text, "expected": {...}} where "expected" uses exactly the output keys (for tool_call: {"tool": name, "args": {...}}; use "none" with empty args for off-topic).`;

async function askJson(system: string, user: string): Promise<Record<string, unknown> | null> {
  const raw = await callLLM(system, user);
  const j = extractJson(raw);
  return j && typeof j === 'object' ? (j as Record<string, unknown>) : null;
}

export interface DesignResult { reply: string; spec: Spec | null; tests: Omit<TestCase, 'id' | 'source'>[]; warnings: Warning[]; changes: Change[]; model: string }

function cleanTests(spec: Spec, raw: unknown): Omit<TestCase, 'id' | 'source'>[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((t): t is { input: string; expected: Record<string, unknown> } => !!t && typeof (t as { input?: unknown }).input === 'string' && !!(t as { expected?: unknown }).expected && typeof (t as { expected?: unknown }).expected === 'object')
    .map(t => ({ input: t.input.trim(), expected: t.expected })).filter(t => t.input.length > 0 && t.input.length < 600)
    .slice(0, 40).filter(t => spec.kind === 'tool_call' ? typeof t.expected.tool === 'string' : outputKeys(spec).every(k => k in t.expected));
}

async function withRepair(system: string, user: string, prev: Spec | null): Promise<{ j: Record<string, unknown>; spec: Spec } | { error: string }> {
  let last = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const j = await askJson(system, attempt === 0 ? user : `${user}\n\nYour previous answer was rejected: ${last} Fix it and answer with only the corrected JSON.`);
    if (!j) { last = 'it was not valid JSON.'; continue; }
    const raw = (j.spec ?? (j.kind ? j : null)) as Spec | null;
    if (!raw) { if (prev) return { j, spec: prev }; last = 'it had no "spec".'; continue; }
    const spec = normalizeSpec(raw);
    const err = validateSpec(spec);
    if (err) { last = err; continue; }
    return { j, spec };
  }
  return { error: last || 'The designer did not return a usable design.' };
}

/** v1: a design from a plain description, with tests. */
export async function createDesign(description: string, takenIds: Set<string>): Promise<DesignResult | { error: string }> {
  const r = await withRepair(`${GUIDE}\n\n${TESTS_RULE}\nAnswer with only JSON: {"reply": "one friendly sentence saying what you built", "spec": {...}, "tests": [...]}`, `The app: ${description}`, null);
  if ('error' in r) return r;
  let id = r.spec.id, i = 2; while (takenIds.has(id)) id = `${r.spec.id}_${i++}`;
  r.spec.id = id;
  return { reply: String(r.j.reply || `Here is a first version of ${r.spec.title}.`), spec: r.spec, tests: cleanTests(r.spec, r.j.tests), warnings: lintSpec(r.spec), changes: [], model: designerLabel() };
}

/** A change request in plain words. The designer may change the design, add tests, or only answer. */
export async function reviseDesign(spec: Spec, tests: TestCase[], chat: ChatMsg[], message: string, failing: { input: string; expected: unknown; got: unknown }[]): Promise<DesignResult | { error: string }> {
  const hist = chat.slice(-6).map(m => `${m.role === 'user' ? 'User' : 'Designer'}: ${m.text}`).join('\n');
  const sys = `${GUIDE}\n\nYou are revising an existing design in conversation with its owner. Keep everything the owner did not ask to change, including the id. If the request needs no design change, answer in "reply" and set "spec" to null. If you change the design, return the COMPLETE new spec. You may add tests for new behaviour in "tests" (same format, only new ones).
Answer with only JSON: {"reply": "one or two plain sentences saying what you did or answering the question", "spec": {...} or null, "tests": [...] }`;
  const user = `Current design:\n${JSON.stringify(spec)}\n\nTests now (${tests.length}): ${tests.slice(0, 12).map(t => JSON.stringify(t.input)).join(', ')}${failing.length ? `\n\nFailing tests on this design: ${JSON.stringify(failing.slice(0, 6))}` : ''}\n\nConversation so far:\n${hist || '(none)'}\n\nOwner: ${message}`;
  const r = await withRepair(sys, user, spec);
  if ('error' in r) return r;
  const changed = JSON.stringify(r.spec) !== JSON.stringify(spec);
  if (changed) r.spec.id = spec.id;
  return { reply: String(r.j.reply || (changed ? 'I updated the design.' : 'No change needed.')), spec: changed ? r.spec : null, tests: cleanTests(r.spec, r.j.tests), warnings: lintSpec(r.spec), changes: changed ? diffSpecs(spec, r.spec) : [], model: designerLabel() };
}

/** Answer as the app would, using the design's instructions. Returns the parsed answer, or null with the raw text. */
export async function preview(spec: Spec, text: string): Promise<{ output: Record<string, unknown> | null; raw: string; ms: number; model: string }> {
  const t0 = Date.now();
  const raw = await callLLM(appInstructions(spec), text);
  const j = extractJson(raw);
  return { output: j && typeof j === 'object' ? (j as Record<string, unknown>) : null, raw, ms: Date.now() - t0, model: designerLabel() };
}

const norm = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9\u00c0-\uffff: ]/g, ' ').replace(/\s+/g, ' ').trim();

/** Compare an answer with what a test expects. Free-text values match when one contains the other. */
export function compareAnswer(spec: Spec, expected: Record<string, unknown>, got: Record<string, unknown> | null): string[] {
  if (!got) return ['no valid answer'];
  const out: string[] = [];
  const texty = (key: string) => {
    if (spec.kind === 'tool_call') return (spec.tools || []).some(t => t.args?.[key]?.type === 'text');
    return spec.fields?.[key]?.type === 'text';
  };
  const eq = (key: string, a: unknown, b: unknown) => { const x = norm(a), y = norm(b); return x === y || (texty(key) && x.length > 0 && y.length > 0 && (x.includes(y) || y.includes(x))); };
  if (spec.kind === 'tool_call') {
    if (norm(expected.tool) !== norm(got.tool)) return [`tool: expected ${expected.tool}, got ${got.tool}`];
    const ea = (expected.args || {}) as Record<string, unknown>, ga = (got.args || {}) as Record<string, unknown>;
    for (const k of Object.keys(ea)) if (!eq(k, ea[k], ga[k])) out.push(`${k}: expected ${ea[k]}, got ${ga[k] ?? 'nothing'}`);
    return out;
  }
  for (const k of Object.keys(expected)) if (!eq(k, expected[k], got[k])) out.push(`${k}: expected ${expected[k]}, got ${got[k] ?? 'nothing'}`);
  return out;
}

/** Run every test (a few at a time) against the design. */
export async function runTests(spec: Spec, tests: TestCase[]) {
  const results: { id: string; ok: boolean; got: unknown; mismatches: string[] }[] = new Array(tests.length);
  let next = 0, model = designerLabel();
  async function worker() {
    for (;;) {
      const i = next++; if (i >= tests.length) return;
      try { const p = await preview(spec, tests[i].input); model = p.model; const mm = compareAnswer(spec, tests[i].expected, p.output); results[i] = { id: tests[i].id, ok: mm.length === 0, got: p.output ?? p.raw, mismatches: mm }; }
      catch (e) { results[i] = { id: tests[i].id, ok: false, got: null, mismatches: [e instanceof Error ? e.message.slice(0, 120) : 'failed'] }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, tests.length) }, worker));
  return { results, passed: results.filter(r => r.ok).length, total: tests.length, model };
}
