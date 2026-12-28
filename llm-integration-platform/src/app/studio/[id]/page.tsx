'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Header } from '@/components/header';
import { humanize } from '@/lib/studio/spec';

interface Warning { where: string; message: string; field?: string; value?: string }
interface Test { id: string; input: string; expected: Record<string, unknown>; source: string }
interface RunRes { id: string; ok: boolean; got: unknown; mismatches: string[] }
interface Run { version: number; model: string; results: RunRes[]; passed: number; total: number }
interface Ver { n: number; note: string; by: string; at: number; tests: { passed: number; total: number } | null; changes: { kind: string; what: string }[] }
interface Msg { role: 'user' | 'designer'; text: string; version?: number; changes?: { kind: string; what: string }[]; model?: string }
interface Spec { id: string; title: string; description: string; kind: string; fields?: Record<string, { type: string; values?: string[] }>; tools?: { name: string; description?: string; args: Record<string, unknown> }[] }
interface Proj { id: string; title: string; current: number; deployed: { version: number; app: string } | null; finalized: { version: number; app: string; build: string; ok: boolean | null; at: number } | null }
interface Data { project: Proj; spec: Spec; warnings: Warning[]; tests: Test[]; run: Run | null; versions: Ver[]; chat: Msg[]; compare?: Compare | null; budget?: { writer: string; checker: string } }
interface Compare { version: number; agree: number; total: number; differs: { input: string; large: unknown; small: unknown }[]; smallPass: number }
interface Job { id: string; stage: string; done: boolean; ok: boolean | null; tail: string; startedAt: number }

const STAGES: [string, string][] = [['pilot', 'Checking the design'], ['data', 'Writing practice examples'], ['build', 'Teaching the small model'], ['export', 'Measuring on 4 CPU cores'], ['bundle', 'Packaging'], ['done', 'Ready']];

function flat(o: unknown, p = ''): [string, string][] {
  if (!o || typeof o !== 'object') return [[p || 'answer', String(o)]];
  return Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => v && typeof v === 'object' && !Array.isArray(v) ? flat(v, p + k + ' ') : [[p + k, Array.isArray(v) ? v.join(', ') : String(v)] as [string, string]]);
}

function Answer({ value }: { value: unknown }) {
  if (!value || typeof value !== 'object') return <p className="text-sm font-mono break-all">{String(value ?? 'No answer')}</p>;
  const o = value as Record<string, unknown>;
  if (typeof o.tool === 'string') {
    const args = flat(o.args);
    return <p className="text-sm">{o.tool === 'none' ? 'No action fits this.' : <><b>{humanize(o.tool)}</b>{args.length ? ' · ' : ''}{args.map(([k, v], i) => <span key={k}>{i ? ' · ' : ''}<span className="text-muted-foreground">{humanize(k)}</span> {v}</span>)}</>}</p>;
  }
  return <dl className="text-sm grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">{flat(o).map(([k, v]) => <div key={k} className="contents"><dt className="text-muted-foreground">{humanize(k)}</dt><dd className="font-medium">{humanize(v)}</dd></div>)}</dl>;
}

export default function Workspace() {
  const { id } = useParams<{ id: string }>();
  const [d, setD] = useState<Data | null>(null);
  const [admin, setAdmin] = useState(false);
  const [msg, setMsg] = useState('');
  const [sending, setSending] = useState(false);
  const [text, setText] = useState('');
  const [pv, setPv] = useState<{ output: Record<string, unknown> | null; raw: string; ms: number; model: string; text: string } | null>(null);
  const [pvBusy, setPvBusy] = useState(false);
  const [wrong, setWrong] = useState<Record<string, string> | null>(null);
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState<'chat' | 'app'>('app');
  const [job, setJob] = useState<Job | null>(null);
  const [showDiff, setShowDiff] = useState<number | null>(null);
  const [newTest, setNewTest] = useState(false);
  const chatEnd = useRef<HTMLDivElement>(null);

  const apply = (j: Data) => setD(prev => ({ ...j, compare: j.compare ?? prev?.compare, budget: j.budget ?? prev?.budget }));
  const load = useCallback(() => fetch(`/api/studio/projects/${id}`).then(r => r.json()).then(j => { if (j.project) apply(j); }).catch(() => {}), [id]);
  useEffect(() => { load(); fetch('/api/studio/projects').then(r => r.json()).then(j => setAdmin(!!j.admin)).catch(() => {}); }, [load]);
  useEffect(() => { chatEnd.current?.scrollIntoView({ block: 'end' }); }, [d?.chat.length]);

  async function post(body: Record<string, unknown>, path = `/api/studio/projects/${id}`) {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Request failed'); return j;
  }

  // follow a finalize job
  useEffect(() => {
    const fin = d?.project.finalized;
    if (!fin || fin.ok !== null || job?.done) return;
    const t = setInterval(async () => {
      const j = await fetch('/api/studio?job=' + fin.build).then(r => r.json()).catch(() => null);
      if (j?.id) { setJob(j); if (j.done) load(); }
    }, 3000);
    return () => clearInterval(t);
  }, [d?.project.finalized, job?.done, load]);

  async function send(text0?: string) {
    const m = (text0 ?? msg).trim(); if (!m || sending) return;
    setSending(true); setErr(''); setMsg('');
    setD(x => x ? { ...x, chat: [...x.chat, { role: 'user', text: m }] } : x);
    try { apply(await post({ action: 'chat', message: m })); } catch (e) { setErr((e as Error).message); load(); } finally { setSending(false); }
  }
  async function tryIt() {
    if (!text.trim()) return; setPvBusy(true); setErr(''); setWrong(null);
    try { setPv({ ...(await post({ action: 'preview', text })), text }); } catch (e) { setErr((e as Error).message); } finally { setPvBusy(false); }
  }
  async function runAll() { setRunning(true); setErr(''); try { apply(await post({ action: 'tests', op: 'run' })); } catch (e) { setErr((e as Error).message); } finally { setRunning(false); } }
  async function saveWrong() {
    if (!pv || !wrong || !d) return;
    const expected = d.spec.kind === 'tool_call' ? (pv.output || {}) : Object.fromEntries(Object.entries(wrong));
    try { apply(await post({ action: 'tests', op: 'add', input: pv.text, expected, source: 'wrong' })); setWrong(null); } catch (e) { setErr((e as Error).message); }
  }
  async function addAsTest() {
    if (!pv?.output) return;
    try { apply(await post({ action: 'tests', op: 'add', input: pv.text, expected: pv.output, source: 'user' })); } catch (e) { setErr((e as Error).message); }
  }
  async function finalize() {
    setErr('');
    try { const j = await post({ action: 'finalize' }); setJob({ id: j.job, stage: 'starting', done: false, ok: null, tail: '', startedAt: Date.now() }); load(); } catch (e) { setErr((e as Error).message); }
  }

  if (!d) return <><Header title="Studio" subtitle="Opening the app…" /></>;
  const p = d.project, spec = d.spec, run = d.run;
  const rate = run ? run.passed / Math.max(1, run.total) : null;
  const fin = p.finalized; const finBusy = !!fin && fin.ok === null;
  const canFinalize = admin && rate !== null && rate >= 0.8 && !finBusy;
  const stageIdx = STAGES.findIndex(([k]) => k === (job?.stage || 'pilot'));

  const keys = spec.kind === 'tool_call' ? null : Object.entries(spec.fields || {});
  const chatPane = (
    <div className="flex flex-col h-full min-h-[420px]">
      <div className="flex-1 overflow-y-auto space-y-3 pr-1" aria-live="polite">
        {d.chat.map((m, i) => (
          <div key={i} className={m.role === 'user' ? 'ml-8' : 'mr-8'}>
            <div className={`text-sm rounded-xl px-3 py-2 ${m.role === 'user' ? 'bg-primary/15' : 'bg-muted/50'}`}>{m.text}</div>
            {m.version ? <p className="text-xs text-muted-foreground mt-1">Version {m.version}{m.changes?.length ? <> · <button className="underline" onClick={() => setShowDiff(showDiff === i ? null : i)}>What changed</button></> : ''}</p> : null}
            {showDiff === i && m.changes && <ul className="text-xs mt-1 space-y-0.5">{m.changes.map((c, j) => <li key={j}><span className={c.kind === 'added' ? 'text-emerald-400' : c.kind === 'removed' ? 'text-red-400' : 'text-amber-400'}>{c.kind === 'added' ? '+' : c.kind === 'removed' ? '−' : '~'}</span> {c.what}</li>)}</ul>}
          </div>
        ))}
        {sending && <div className="mr-8 text-sm rounded-xl px-3 py-2 bg-muted/50 text-muted-foreground" role="status">Working on it…</div>}
        <div ref={chatEnd} />
      </div>
      {d.warnings.length > 0 && admin && (
        <div className="mt-3 space-y-1.5">
          {d.warnings.slice(0, 2).map((w, i) => (
            <div key={i} className="text-xs rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 flex items-start gap-2">
              <span className="flex-1">{w.message}</span>
              <button className="underline whitespace-nowrap" disabled={sending} onClick={() => send(`Fix this: ${w.message}`)}>Fix</button>
            </div>
          ))}
        </div>
      )}
      {admin ? (
        <form className="mt-3 flex gap-2" onSubmit={e => { e.preventDefault(); send(); }}>
          <input id="studio-chat" value={msg} onChange={e => setMsg(e.target.value)} disabled={sending} placeholder="Ask for a change…" className="flex-1 text-sm rounded-lg border bg-transparent px-3 py-2" />
          <button className="text-sm px-3 py-2 rounded-lg bg-primary text-primary-foreground disabled:opacity-50" disabled={sending || !msg.trim()}>Send</button>
        </form>
      ) : <p className="text-xs text-muted-foreground mt-3">Only admins can change this app.</p>}
    </div>
  );

  const appPane = (
    <div className="space-y-6">
      <section aria-label="Try the app" className="space-y-3">
        <div className="flex gap-2">
          <input id="studio-input" value={text} onChange={e => setText(e.target.value)} onKeyDown={e => e.key === 'Enter' && tryIt()} placeholder="Type an input and press Enter" className="flex-1 text-sm rounded-lg border bg-transparent px-3 py-2" />
          <button onClick={tryIt} disabled={pvBusy || !text.trim()} className="text-sm px-3 py-2 rounded-lg border disabled:opacity-50">{pvBusy ? '…' : 'Run'}</button>
        </div>
        {pv && (
          <div className="rounded-xl border p-4 space-y-2">
            {wrong && keys ? (
              <div className="space-y-2">
                {keys.map(([k, f]) => <label key={k} className="grid grid-cols-[110px_1fr] items-center gap-2 text-sm"><span className="text-muted-foreground">{humanize(k)}</span>
                  {f.values ? <select value={wrong[k] ?? ''} onChange={e => setWrong({ ...wrong, [k]: e.target.value })} className="bg-transparent border rounded px-2 py-1">{f.values.map(v => <option key={v} value={v}>{humanize(v)}</option>)}</select>
                    : <input value={wrong[k] ?? ''} onChange={e => setWrong({ ...wrong, [k]: e.target.value })} className="bg-transparent border rounded px-2 py-1" />}</label>)}
                <div className="flex gap-3 text-sm"><button className="underline" onClick={saveWrong}>Save as a test</button><button className="text-muted-foreground underline" onClick={() => setWrong(null)}>Cancel</button></div>
              </div>
            ) : <Answer value={pv.output ?? pv.raw} />}
            {!wrong && <div className="flex items-center gap-4 text-xs text-muted-foreground"><span>{(pv.ms / 1000).toFixed(1)} s · {pv.model.split(':').pop()}</span>
              {admin && pv.output && <button className="underline" onClick={addAsTest}>Add as test</button>}
              {admin && keys && pv.output && <button className="underline" onClick={() => setWrong(Object.fromEntries(keys.map(([k]) => [k, String(pv.output![k] ?? '')])))}>Wrong?</button>}</div>}
          </div>
        )}
        {err && <p className="text-sm text-red-400" role="alert">{err}</p>}
      </section>

      <section aria-label="Tests" className="space-y-2">
        <div className="flex items-center gap-3">
          <h2 className="font-semibold">Tests</h2>
          <span className="text-sm text-muted-foreground">{run ? `${run.passed} of ${run.total} pass on version ${run.version}` : `${d.tests.length} tests, not run yet`}</span>
          <span className="flex-1" />
          {admin && <button onClick={() => setNewTest(v => !v)} className="text-sm underline text-muted-foreground">Add test</button>}
          <button onClick={runAll} disabled={running || !d.tests.length} className="text-sm px-3 py-1.5 rounded-lg border disabled:opacity-50">{running ? 'Running…' : 'Run all'}</button>
        </div>
        {run && <div className="h-1.5 rounded bg-muted overflow-hidden"><div className="h-full bg-emerald-500" style={{ width: `${(rate ?? 0) * 100}%` }} /></div>}
        {newTest && <p className="text-xs text-muted-foreground">Type an input above, run it, then choose “Add as test”, or “Wrong?” to fix the answer first.</p>}
        <ul className="divide-y text-sm border rounded-xl">
          {d.tests.map(t => {
            const r = run?.results.find(x => x.id === t.id);
            return <li key={t.id} className="px-3 py-2 flex gap-3 items-start">
              <span className={`mt-0.5 text-xs ${!r ? 'text-muted-foreground' : r.ok ? 'text-emerald-400' : 'text-red-400'}`} aria-label={!r ? 'not run' : r.ok ? 'passes' : 'fails'}>{!r ? '○' : r.ok ? '✓' : '✗'}</span>
              <div className="flex-1 min-w-0"><p className="break-words">{t.input}</p>
                {r && !r.ok && <p className="text-xs text-red-400 mt-0.5">{r.mismatches.map(m => m.replace(/_/g, ' ')).join(' · ')}</p>}
                {!r?.ok && <p className="text-xs text-muted-foreground mt-0.5">Expected: {flat(t.expected).map(([k, v]) => `${humanize(k)} ${humanize(v)}`).join(' · ')}</p>}</div>
              {admin && <button className="text-xs text-muted-foreground underline" onClick={async () => { try { apply(await post({ action: 'tests', op: 'delete', testId: t.id })); } catch (e) { setErr((e as Error).message); } }}>Remove</button>}
            </li>;
          })}
        </ul>
      </section>

      <section aria-label="Finalize" className="rounded-xl border p-4 space-y-3">
        {finBusy || (job && !job.done) ? (
          <div className="space-y-2" role="status">
            <p className="font-semibold">Making {p.title} run on devices</p>
            <ol className="text-sm space-y-1">{STAGES.map(([k, label], i) => <li key={k} className={i < stageIdx ? 'text-emerald-400' : i === stageIdx ? 'font-medium' : 'text-muted-foreground'}>{i < stageIdx ? '●' : i === stageIdx ? '◐' : '○'} {label}</li>)}</ol>
            <p className="text-xs text-muted-foreground">Usually 10 to 40 minutes. You can keep refining the design meanwhile; this build uses version {fin?.version}.{admin && <> <button className="underline" onClick={async () => { try { apply(await post({ action: 'cancel' })); setJob(null); } catch (e) { setErr((e as Error).message); } }}>Cancel the build</button></>}</p>
            {job?.tail && <details><summary className="text-xs cursor-pointer text-muted-foreground">Details</summary><pre className="text-xs whitespace-pre-wrap text-muted-foreground">{job.tail}</pre></details>}
          </div>
        ) : fin?.ok ? (
          <div className="space-y-2">
            <p className="font-semibold">Small model ready <span className="text-xs font-normal text-muted-foreground">· built from version {fin.version}</span></p>
            <FinalCard id={id} d={d} onChange={apply} admin={admin} />
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <button onClick={finalize} disabled={!canFinalize} className="text-sm px-4 py-2 rounded-lg bg-primary text-primary-foreground disabled:opacity-50">Finalize for devices</button>
            <span className="text-xs text-muted-foreground">{!admin ? 'Only admins can finalize.' : rate === null ? 'Run the tests first.' : rate < 0.8 ? `At least 80% of tests must pass (now ${Math.round(rate * 100)}%). Ask the designer to fix the failing ones.` : 'Trains a small model on this version. It runs offline on phones, laptops and the web.'}</span>
            {fin && fin.ok === false && <span className="text-xs text-red-400 w-full">The last build did not finish. {job?.tail?.split('\n').slice(-2).join(' ')}</span>}
          </div>
        )}
      </section>
    </div>
  );

  return (
    <>
      <Header title={p.title} subtitle={spec.description} />
      <div className="px-4 py-4 md:px-6 lg:px-8 page-container">
        <div className="flex items-center gap-3 mb-4 text-sm">
          <Link href="/studio" className="text-muted-foreground hover:text-foreground">‹ Studio</Link>
          <span className="flex-1" />
          <label className="text-xs text-muted-foreground">Version
            <select value={p.current} onChange={async e => { const n = Number(e.target.value); if (n !== p.current && admin) { try { apply(await post({ action: 'restore', version: n })); } catch (x) { setErr((x as Error).message); } } }} disabled={!admin} className="ml-2 bg-transparent border rounded px-2 py-1 text-sm text-foreground">
              {d.versions.slice().reverse().map(v => <option key={v.n} value={v.n}>{v.n === p.current ? `v${v.n} (current)` : `Restore v${v.n}`}{v.tests ? ` · ${v.tests.passed}/${v.tests.total}` : ''}</option>)}
            </select></label>
        </div>
        <div className="lg:hidden flex gap-1 mb-3" role="tablist">{(['app', 'chat'] as const).map(t => <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={`flex-1 text-sm py-2 rounded-lg border ${tab === t ? 'bg-primary/15 border-primary/50' : ''}`}>{t === 'app' ? 'App' : 'Chat'}</button>)}</div>
        <div className="grid gap-6 lg:grid-cols-[minmax(300px,2fr)_3fr]">
          <div className={`${tab === 'chat' ? '' : 'hidden'} lg:block lg:sticky lg:top-4 lg:self-start lg:h-[calc(100vh-9rem)]`}>{chatPane}</div>
          <div className={`${tab === 'app' ? '' : 'hidden'} lg:block min-w-0`}>{appPane}</div>
        </div>
      </div>
    </>
  );
}

function FinalCard({ id, d, onChange, admin }: { id: string; d: Data; onChange: (j: Data) => void; admin: boolean }) {
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const p = d.project; const c = d.compare && d.compare.version === p.finalized?.version ? d.compare : null;
  async function post(body: Record<string, unknown>) {
    const r = await fetch(`/api/studio/projects/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Failed'); return j;
  }
  async function compare() { setBusy(true); setErr(''); try { onChange(await post({ action: 'compare' })); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } }
  async function deploy() { setBusy(true); setErr(''); try { onChange(await post({ action: 'deploy' })); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } }
  const app = p.finalized!.app;
  return (
    <div className="space-y-2 text-sm">
      {c ? <>
        <p>The small model gives the same answer as the large model on <b>{c.agree} of {c.total}</b> of your tests, and passes <b>{c.smallPass} of {c.total}</b>.</p>
        {c.differs.length > 0 && <details open><summary className="cursor-pointer text-muted-foreground">Where they differ ({c.differs.length})</summary>
          <ul className="mt-1 space-y-2">{c.differs.slice(0, 6).map((x, i) => <li key={i} className="text-xs"><p>“{x.input}”</p><p className="text-muted-foreground">Large: {flat(x.large).map(([k, v]) => `${humanize(k)} ${humanize(v)}`).join(' · ')}</p><p className="text-muted-foreground">Small: {flat(x.small).map(([k, v]) => `${humanize(k)} ${humanize(v)}`).join(' · ')}</p></li>)}</ul></details>}
      </> : <button onClick={compare} disabled={busy} className="underline">{busy ? 'Comparing…' : 'Compare with the large model on my tests'}</button>}
      <div className="flex flex-wrap items-center gap-4 pt-1">
        {admin && (p.deployed?.version === p.finalized!.version
          ? <span className="text-emerald-400">Deployed · version {p.deployed.version}</span>
          : <button onClick={deploy} disabled={busy} className="px-4 py-2 rounded-lg bg-primary text-primary-foreground disabled:opacity-50">Deploy</button>)}
        <a className="underline" href={`/api/forge/files/${app}/index.html`} target="_blank" rel="noreferrer">Web app</a>
        <a className="underline" href={`/api/forge/files/${app}/app.json`}>App file</a>
        <span className="text-xs text-muted-foreground">Keep improving: change the design above and finalize again; this version stays deployed until a newer one is.</span>
      </div>
      {err && <p className="text-red-400">{err}</p>}
    </div>
  );
}
