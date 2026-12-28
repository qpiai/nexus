'use client';

import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { X } from 'lucide-react';

export interface TourStep { target: string; title: string; body: string }

/**
 * A short guided tour: highlights one element at a time (by data-tour="..."), with Next / Back / Skip.
 * Starts once on a person's first visit (remembered in localStorage) and can be replayed.
 */
export function Tour({ id, steps, run, onClose }: { id: string; steps: TourStep[]; run: boolean; onClose: () => void }) {
  const [i, setI] = useState(0);
  const [box, setBox] = useState<DOMRect | null>(null);
  const step = steps[i];

  const measure = useCallback(() => {
    const el = step && document.querySelector(`[data-tour="${step.target}"]`);
    if (!el) { setBox(null); return; }
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => { const r = el.getBoundingClientRect(); setBox(r.width > 0 && r.height > 0 ? r : null); }, 250);   // hidden on small screens (e.g. the sidebar): show a centred card instead
  }, [step]);

  useLayoutEffect(() => { if (run) measure(); }, [run, i, measure]);
  useEffect(() => {
    if (!run) return;
    const on = () => measure();
    window.addEventListener('resize', on);
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') finish(); if (e.key === 'ArrowRight') next(); if (e.key === 'ArrowLeft') setI((x) => Math.max(0, x - 1)); };
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('resize', on); window.removeEventListener('keydown', key); };
  });

  const finish = () => { try { localStorage.setItem(`nexus-tour-${id}`, 'done'); } catch { /* private mode */ } setI(0); onClose(); };
  const next = () => (i + 1 < steps.length ? setI(i + 1) : finish());
  if (!run || !step) return null;

  const pad = 8;
  const card = box
    ? { top: Math.min(window.innerHeight - 220, box.bottom + 12), left: Math.max(12, Math.min(window.innerWidth - Math.min(320, window.innerWidth - 24) - 12, box.left)) }
    : { top: Math.max(12, window.innerHeight / 2 - 100), left: Math.max(12, window.innerWidth / 2 - Math.min(320, window.innerWidth - 24) / 2) };

  return (
    <div className="fixed inset-0 z-[100]" role="dialog" aria-modal="true" aria-label={step.title}>
      {/* Click-away layer; the highlight's huge shadow dims everything except the element */}
      <div className="absolute inset-0" onClick={finish} style={box ? undefined : { background: 'rgba(0,0,0,0.6)' }} />
      {box && <div className="pointer-events-none absolute rounded-[14px] ring-2 ring-primary transition-all duration-200"
        style={{ top: box.top - pad, left: box.left - pad, width: box.width + pad * 2, height: box.height + pad * 2, boxShadow: '0 0 0 9999px rgba(0,0,0,0.6)' }} />}
      <div className="absolute w-[min(20rem,calc(100vw-24px))] rounded-xl border border-white/10 bg-card p-4 shadow-2xl" style={card}>
        <div className="flex items-start gap-2">
          <div className="flex-1">
            <div className="text-[11px] uppercase tracking-wider text-muted-foreground">Step {i + 1} of {steps.length}</div>
            <div className="mt-0.5 font-semibold">{step.title}</div>
          </div>
          <button onClick={finish} aria-label="Close tour" className="text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>
        </div>
        <p className="mt-2 text-sm text-muted-foreground leading-relaxed">{step.body}</p>
        <div className="mt-4 flex items-center gap-2">
          <div className="flex gap-1">{steps.map((_, k) => <span key={k} className={`h-1.5 w-1.5 rounded-full ${k === i ? 'bg-primary' : 'bg-white/20'}`} />)}</div>
          <span className="flex-1" />
          {i > 0 && <button onClick={() => setI(i - 1)} className="rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground">Back</button>}
          <button onClick={next} className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground">{i + 1 < steps.length ? 'Next' : 'Done'}</button>
        </div>
      </div>
    </div>
  );
}

/** true on a person's first visit to this tour. */
export function useFirstVisit(id: string): [boolean, (v: boolean) => void] {
  const [run, setRun] = useState(false);
  useEffect(() => { try { if (!localStorage.getItem(`nexus-tour-${id}`)) setTimeout(() => setRun(true), 600); } catch { /* ignore */ } }, [id]);
  return [run, setRun];
}
