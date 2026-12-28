/**
 * An app design ("spec") for Studio: what the app reads, what it must answer, and the rules for each answer.
 * Mirrors research/forge/autospec.py (validate) and datagen.py (labeler prompt), so the large model that previews an app
 * sees the same instructions the small model's training data is labelled with.
 */
export type Kind = 'tool_call' | 'classify' | 'extract';

export interface ArgSpec { type: string; values?: string[]; help?: Record<string, string>; pool?: string[]; min?: number; max?: number; from?: string; to?: string; description?: string }
export interface Spec {
  id: string; title: string; description: string; kind: Kind; clients: string[]; system: string;
  tools?: { name: string; description?: string; args: Record<string, ArgSpec> }[];
  fields?: Record<string, ArgSpec>;
  none_share?: number; none_examples?: string[]; cue_rule?: string; origin?: string;
  [k: string]: unknown;
}

export const SAFE_APP_ID = /^[a-z][a-z0-9_]{1,40}$/;

/** "same_day" -> "Same day". */
export function humanize(key: string): string {
  const s = key.replace(/[_-]+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function normValues(a: ArgSpec) {
  if (!Array.isArray(a.values)) return;
  const map = (v: unknown) => (v === true ? 'yes' : v === false ? 'no' : String(v));
  a.values = a.values.map(map);
  if (a.help && typeof a.help === 'object') {
    a.help = Object.fromEntries(Object.entries(a.help).map(([k, v]) => [k === 'true' ? 'yes' : k === 'false' ? 'no' : k, v]));
  }
}

/** Fix the common slips of language models in place (true/false choice values, a missing kind). */
export function normalizeSpec(s: Spec): Spec {
  if (!s.kind) s.kind = s.tools ? 'tool_call' : (Object.values(s.fields || {}).some(f => f.type !== 'choice') ? 'extract' : 'classify');
  for (const t of s.tools || []) for (const a of Object.values(t.args || {})) normValues(a);
  for (const a of Object.values(s.fields || {})) normValues(a);
  if (!Array.isArray(s.clients) || !s.clients.length) s.clients = ['web'];
  return s;
}

const restates = (label: string, text: string) => text.trim().toLowerCase().replace(/_/g, ' ') === label.toLowerCase().replace(/_/g, ' ');

/** Hard problems: the pipeline cannot build this spec. Returns a plain-language message or null. */
export function validateSpec(s: unknown): string | null {
  if (!s || typeof s !== 'object') return 'The design is not a JSON object.';
  const x = s as Spec;
  for (const k of ['id', 'title', 'description', 'kind', 'system'] as const) if (typeof x[k] !== 'string' || !x[k]) return `The design is missing "${k}".`;
  if (!SAFE_APP_ID.test(x.id)) return 'The app id must be lowercase letters, digits and underscores, starting with a letter.';
  if (x.kind === 'tool_call') {
    if (!x.tools?.length) return 'A tool-calling app needs at least one tool.';
    for (const t of x.tools) for (const [n, a] of Object.entries(t.args || {})) {
      if (a.type === 'text' && (a.pool?.length || 0) < 5) return `Argument "${n}" of ${t.name} needs at least 5 example values.`;
      if (a.type === 'choice' && (a.values?.length || 0) < 2) return `Argument "${n}" of ${t.name} needs at least 2 choices.`;
    }
  } else if (x.kind === 'classify' || x.kind === 'extract') {
    if (!x.fields || !Object.keys(x.fields).length) return 'The app needs at least one thing to decide or extract.';
    for (const [n, a] of Object.entries(x.fields)) {
      if (a.type === 'choice' && (a.values?.length || 0) < 2) return `"${humanize(n)}" needs at least 2 possible answers.`;
      if (a.type === 'text' && (a.pool?.length || 0) < 5) return `"${humanize(n)}" needs at least 5 example values.`;
      if (x.kind === 'classify' && a.type === 'choice' && (!a.help || typeof a.help !== 'object')) return `"${humanize(n)}" needs a rule for each answer.`;
    }
  } else return 'The kind must be tool_call, classify or extract.';
  return null;
}

export interface Warning { where: string; message: string; field?: string; value?: string }

/** Soft problems: the build would run but quality will suffer. Each names the output and the answer concerned. */
export function lintSpec(s: Spec): Warning[] {
  const w: Warning[] = [];
  const keys = s.kind === 'tool_call' ? Array.from(new Set((s.tools || []).flatMap(t => Object.keys(t.args || {})))) : Object.keys(s.fields || {});
  const missing = keys.filter(k => !s.system.includes(k));
  if (missing.length) w.push({ where: 'instructions', message: `The instructions never mention ${missing.map(k => `"${k}"`).join(', ')}. The model cannot know what to write unless the instructions name each output.` });
  if (s.kind === 'tool_call' && (s.tools || []).length === 1 && Object.values(s.tools![0].args || {}).every(a => a.type === 'text'))
    w.push({ where: 'tools', message: 'The app has one tool with only free-text arguments. Nothing is being decided; consider several tools or choice arguments.' });
  if (s.kind === 'classify') {
    for (const [n, a] of Object.entries(s.fields || {})) {
      if (a.type !== 'choice') continue;
      const help = a.help || {};
      const seen = new Map<string, string>();
      for (const v of a.values || []) {
        const h = String(help[v] ?? '');
        if (!h) { w.push({ where: n, field: n, value: v, message: `"${humanize(n)}: ${humanize(v)}" has no rule.` }); continue; }
        if (restates(v, h)) w.push({ where: n, field: n, value: v, message: `The rule for "${humanize(n)}: ${humanize(v)}" only repeats its name. Say what in the message shows it.` });
        if (h.trim().split(/\s+/).length < 4) w.push({ where: n, field: n, value: v, message: `The rule for "${humanize(n)}: ${humanize(v)}" is very short. Name the cue a reader would see in the message.` });
        const dup = seen.get(h.trim().toLowerCase()); if (dup) w.push({ where: n, field: n, value: v, message: `"${humanize(v)}" and "${humanize(dup)}" have the same rule.` });
        seen.set(h.trim().toLowerCase(), v);
      }
      if ((a.values || []).length === 2 && (a.values || []).every(v => v === 'yes' || v === 'no')) {
        const no = String(help.no ?? ''); const yes = String(help.yes ?? '');
        if (yes && no && /\b(not|no|never|without|doesn't|does not)\b/i.test(no) && !/\b(asks|says|mentions|gives|includes|states|writes|uses)\b/i.test(no))
          w.push({ where: n, field: n, value: 'no', message: `"${humanize(n)}: No" is described only as the absence of "Yes". Say what a "No" message looks like.` });
      }
    }
  }
  return w;
}

function argLine(n: string, a: ArgSpec): string {
  return `${n}${a.values ? ` (${a.values.join('|')})` : ` (${a.type})`}`;
}

/** The instructions the large model follows when it answers as the app (same content the training labeller sees). */
export function appInstructions(s: Spec): string {
  if (s.kind === 'tool_call') {
    const tl = (s.tools || []).map(t => `- ${t.name}(${Object.entries(t.args || {}).map(([n, a]) => argLine(n, a)).join(', ')}): ${t.description || ''}`).join('\n');
    return `${s.system}\nTools:\n${tl}\n- none(): when no tool fits\nRules: time is 24-hour HH:MM. Copy names, places and phrases exactly as spoken. Output only JSON of the form {"tool": name, "args": {...}}.`;
  }
  const fl = Object.entries(s.fields || {}).map(([n, a]) => `- ${n}: ` + (a.values ? 'one of ' + a.values.join('|') : a.type) + (a.help ? ' — ' + Object.entries(a.help).map(([v, h]) => `${v}: ${h}`).join('; ') : '')).join('\n');
  return `${s.system}\nFields:\n${fl}\nOutput only JSON.`;
}

/** What the answer must look like, as a short description for the designer and the tests. */
export function outputKeys(s: Spec): string[] {
  return s.kind === 'tool_call' ? ['tool', ...Array.from(new Set((s.tools || []).flatMap(t => Object.keys(t.args || {}))))] : Object.keys(s.fields || {});
}

/** Pull the first JSON object out of a model reply (it may arrive in a code fence or with chatter around it). */
export function extractJson(text: string): unknown | null {
  if (!text) return null;
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const cands = [fence?.[1], text];
  for (const c of cands) {
    if (!c) continue;
    const a = c.indexOf('{'); if (a < 0) continue;
    let depth = 0, inStr = false, esc = false;
    for (let i = a; i < c.length; i++) {
      const ch = c[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true; else if (ch === '{') depth++; else if (ch === '}' && --depth === 0) { try { return JSON.parse(c.slice(a, i + 1)); } catch { break; } }
    }
  }
  return null;
}

export interface Change { kind: 'added' | 'removed' | 'changed'; what: string }

/** A plain list of what differs between two designs, for the "What changed" line. */
export function diffSpecs(a: Spec | null, b: Spec): Change[] {
  const out: Change[] = [];
  if (!a) return out;
  const cmpFields = (x: Record<string, ArgSpec>, y: Record<string, ArgSpec>, label: (n: string) => string) => {
    for (const n of Object.keys(y)) if (!(n in x)) out.push({ kind: 'added', what: label(n) });
    for (const n of Object.keys(x)) if (!(n in y)) out.push({ kind: 'removed', what: label(n) });
    for (const n of Object.keys(y)) if (n in x) {
      const xv = x[n].values || [], yv = y[n].values || [];
      for (const v of yv) if (!xv.includes(v)) out.push({ kind: 'added', what: `${label(n)}: ${humanize(v)}` });
      for (const v of xv) if (!yv.includes(v)) out.push({ kind: 'removed', what: `${label(n)}: ${humanize(v)}` });
      for (const v of yv) if (xv.includes(v) && JSON.stringify(x[n].help?.[v]) !== JSON.stringify(y[n].help?.[v])) out.push({ kind: 'changed', what: `Rule for ${label(n)}: ${humanize(v)}` });
      if ((x[n].pool || []).length !== (y[n].pool || []).length) out.push({ kind: 'changed', what: `Examples for ${label(n)}` });
    }
  };
  if (a.kind === 'tool_call' && b.kind === 'tool_call') {
    const ta = Object.fromEntries((a.tools || []).map(t => [t.name, t])), tb = Object.fromEntries((b.tools || []).map(t => [t.name, t]));
    for (const n of Object.keys(tb)) { if (!(n in ta)) out.push({ kind: 'added', what: `Tool ${humanize(n)}` }); else cmpFields(ta[n].args || {}, tb[n].args || {}, k => `${humanize(n)} ${humanize(k)}`); }
    for (const n of Object.keys(ta)) if (!(n in tb)) out.push({ kind: 'removed', what: `Tool ${humanize(n)}` });
  } else cmpFields(a.fields || {}, b.fields || {}, humanize);
  if (a.system !== b.system) out.push({ kind: 'changed', what: 'Instructions' });
  if (a.title !== b.title) out.push({ kind: 'changed', what: 'Title' });
  if (a.description !== b.description) out.push({ kind: 'changed', what: 'Description' });
  return out;
}
