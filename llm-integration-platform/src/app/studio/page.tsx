'use client';

import { useCallback, useEffect, useState } from 'react';
import { StudioTabs } from '@/components/section-tabs';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Header } from '@/components/header';
import { Card, CardContent } from '@/components/ui/card';

interface Proj { id: string; title: string; description: string; updatedAt: number; current: number; deployed: { version: number } | null; finalized: { ok: boolean | null; version: number; app: string } | null; tests: { passed: number; total: number } | null }
interface AppInfo { id: string; title: string }

const IDEAS = [
  'Read a bike shop customer message and decide the repair, whether it can be done the same day, and whether to call back.',
  'Turn a spoken request to a smart home hub into an action: lights, thermostat, lock, music or timer, with the room and value.',
  'Pull the carrier, tracking number, weight and delivery date out of a freight delivery note.',
];

const ago = (t: number) => { const s = Math.max(1, Math.round((Date.now() - t) / 1000)); return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };

export default function StudioHome() {
  const router = useRouter();
  const [projects, setProjects] = useState<Proj[]>([]);
  const [apps, setApps] = useState<AppInfo[]>([]);
  const [designer, setDesigner] = useState('');
  const [admin, setAdmin] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const load = useCallback(() => {
    fetch('/api/studio/projects').then(r => r.json()).then(d => { setProjects(d.projects || []); setApps(d.apps || []); setDesigner(d.designer || ''); setAdmin(!!d.admin); }).catch(() => {});
  }, []);
  useEffect(load, [load]);

  async function create() {
    setErr(''); setBusy(true);
    try {
      const r = await fetch('/api/studio/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ description: text }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Could not create the app');
      router.push(`/studio/${d.id}`);
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  }

  const onApp = new Set(projects.filter(p => p.finalized?.ok).map(p => p.id));
  const have = new Set(projects.map(p => p.finalized?.app).filter(Boolean));
  async function open(app: string) {
    setErr('');
    try { const r = await fetch('/api/studio/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ importApp: app }) }); const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Could not open'); router.push(`/studio/${d.id}`); }
    catch (e) { setErr((e as Error).message); }
  }
  return (
    <>
      <Header title="Studio" subtitle="Describe an app. A large model designs it and you try it at once. Finalize turns it into a small model for devices." />
      <StudioTabs />
      <div className="px-4 py-6 md:px-6 md:py-8 lg:px-8 space-y-8 page-container max-w-5xl">
        {admin ? (
          <section className="space-y-3">
            <label htmlFor="studio-desc" className="text-lg font-semibold">What should your app do?</label>
            <textarea id="studio-desc" autoFocus value={text} onChange={e => setText(e.target.value)} rows={3} disabled={busy}
              onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && text.trim().length >= 15) create(); }}
              placeholder="Say what goes in and what answer should come out."
              className="w-full text-sm rounded-xl border bg-transparent p-3 focus:outline-none focus:ring-2 focus:ring-primary/60" />
            <div className="flex flex-wrap items-center gap-2">
              {IDEAS.map((t, i) => <button key={i} disabled={busy} onClick={() => setText(t)} className="text-xs px-2.5 py-1 rounded-full border text-muted-foreground hover:text-foreground">{t.split(' ').slice(0, 6).join(' ')}…</button>)}
              <span className="flex-1" />
              <button onClick={create} disabled={busy || text.trim().length < 15} className="text-sm px-4 py-2 rounded-lg bg-primary text-primary-foreground disabled:opacity-50">{busy ? 'Designing…' : 'Create'}</button>
            </div>
            {busy && <p className="text-sm text-muted-foreground" role="status">{designer ? `${designer.split(':').pop()} is writing the design and its tests. This takes about half a minute.` : 'Designing…'}</p>}
            {err && <p className="text-sm text-red-400" role="alert">{err}</p>}
          </section>
        ) : <p className="text-sm text-muted-foreground">Ask an admin to create apps. You can open the ones below.</p>}

        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Your apps</h2>
          {projects.length === 0 && apps.length === 0 && <p className="text-sm text-muted-foreground">Nothing here yet.</p>}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {projects.map(p => (
              <Link key={p.id} href={`/studio/${p.id}`}>
                <Card className="h-full hover:border-primary/60 transition-colors"><CardContent className="p-4 space-y-2">
                  <div className="flex items-start justify-between gap-2"><h3 className="font-semibold leading-snug">{p.title}</h3>
                    <span className={`text-[11px] px-2 py-0.5 rounded-full whitespace-nowrap ${onApp.has(p.id) ? 'bg-emerald-500/15 text-emerald-400' : 'bg-amber-500/15 text-amber-400'}`}>{onApp.has(p.id) ? 'On device' : p.finalized && p.finalized.ok === null ? 'Building' : 'Draft'}</span></div>
                  <p className="text-xs text-muted-foreground line-clamp-2">{p.description}</p>
                  <p className="text-xs text-muted-foreground">Version {p.current}{p.tests ? ` · ${p.tests.passed} of ${p.tests.total} tests pass` : ''} · {ago(p.updatedAt)}</p>
                </CardContent></Card>
              </Link>
            ))}
          </div>
        </section>

        {apps.filter(a => !have.has(a.id)).length > 0 && (
          <section className="space-y-2">
            <h2 className="text-lg font-semibold">Apps built earlier</h2>
            <p className="text-sm text-muted-foreground">These already run on devices. Open one to test it here and change it with the designer.</p>
            <div className="flex flex-wrap gap-2">{apps.filter(a => !have.has(a.id)).map(a => <button key={a.id} onClick={() => open(a.id)} disabled={!admin} className="text-sm px-3 py-1.5 rounded-lg border hover:border-primary/60 disabled:opacity-60">{a.title}</button>)}</div>
          </section>
        )}
      </div>
    </>
  );
}
