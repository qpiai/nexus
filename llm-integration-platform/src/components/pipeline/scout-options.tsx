'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { AlertTriangle, CheckCircle2, ChevronDown, FlaskConical, Gauge, Loader2, Star, Thermometer, XCircle } from 'lucide-react';
import { InfoTip } from '@/components/ui/info-tip';

export interface ScoutOptionLite {
  rank: number;
  acquisition: 'download' | 'quantize' | 'external';
  modelName: string;
  repo?: string;
  file?: string;
  quant: string;
  sizeGB: number;
  memGB: number;
  budgetGB: number;
  marginPct: number;
  placement: string;
  tps: number;
  ctx: number;
  reasons: string[];
  warnings: string[];
  measured?: { source: string; runs: number; tokensPerSec?: number; passRate?: number; peakTemp?: number };
  quality?: number;
  line: string;
}

interface ValidationView {
  id: string;
  stage: string;
  error?: string;
  serverDownload?: { status: string; bytesDone: number; bytesTotal: number };
  job?: {
    status: string; total: number; completed: number;
    summary?: { avgTokensPerSec: number; passed?: number; failed?: number; maxTemperature: number; throttleRatio?: number; p50LatencyMs: number };
    loadPlan?: { ctx?: number; placement?: string; totalGB?: number; headroomPct?: number };
    results: { id: string; passed?: boolean; tokensPerSec: number; error?: string; output: string }[];
  };
}

const STAGE_TEXT: Record<string, string> = {
  server_download: 'Fetching the model to the server (verified)…',
  dispatched: 'Sent to the device…',
  waiting_for_device: 'Waiting for the device to come online…',
  device_preparing: 'Device is downloading/checking the model…',
  running: 'Running checks on the device…',
  done: 'Validation complete',
  failed: 'Validation failed',
  cancelled: 'Cancelled',
};

/** Run the task-matched check suite on a connected device and show what really happened. */
export function ValidateOnDevice({ deviceId, option, task }: { deviceId: string; option: ScoutOptionLite; task?: unknown }) {
  const [v, setV] = useState<ValidationView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [soak, setSoak] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);

  const start = async () => {
    setError(null);
    const res = await fetch('/api/scout/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, repo: option.repo, file: option.file, modelName: option.modelName, task, soak: soak ? 10 : 0 }),
    });
    const data = await res.json();
    if (!res.ok) { setError(data.error || 'Could not start validation'); return; }
    setV(data);
    timer.current = setInterval(async () => {
      const r = await fetch(`/api/scout/validate?id=${encodeURIComponent(data.id)}`);
      if (!r.ok) return;
      const next: ValidationView = await r.json();
      setV(next);
      if (['done', 'failed', 'cancelled'].includes(next.stage) && timer.current) clearInterval(timer.current);
    }, 1500);
  };

  if (!option.repo || !option.file) return null;
  const s = v?.job?.summary;
  const passTotal = s ? (s.passed ?? 0) + (s.failed ?? 0) : 0;

  return (
    <div className="rounded-xl border border-white/[0.06] p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <FlaskConical className="h-4 w-4 text-cyan-400" />
        <p className="text-sm font-semibold flex-1">Validate on your device</p>
        {!v && (
          <>
            <label className="text-xs text-muted-foreground flex items-center gap-1.5">
              <input type="checkbox" checked={soak} onChange={(e) => setSoak(e.target.checked)} /> include heat soak (10 long generations)
            </label>
            <Button size="sm" onClick={start}><FlaskConical className="h-3.5 w-3.5" />Run checks</Button>
          </>
        )}
      </div>
      <p className="text-[11px] text-muted-foreground">
        The device downloads the model (SHA-256 verified), runs its own memory safety plan, then answers checks matched to your task. Results improve future recommendations.
      </p>
      {error && <p className="text-xs text-red-400">{error}</p>}
      {v && (
        <div className="space-y-2 text-xs">
          <p className={v.stage === 'failed' ? 'text-red-400' : v.stage === 'done' ? 'text-emerald-400' : 'text-muted-foreground'}>
            {['done', 'failed'].includes(v.stage) ? null : <Loader2 className="h-3 w-3 inline mr-1 animate-spin" />}
            {STAGE_TEXT[v.stage] ?? v.stage}
            {v.stage === 'server_download' && v.serverDownload && v.serverDownload.bytesTotal ? ` ${Math.round((v.serverDownload.bytesDone / v.serverDownload.bytesTotal) * 100)}%` : ''}
            {v.job && v.stage === 'running' ? ` (${v.job.completed}/${v.job.total})` : ''}
          </p>
          {v.error && <p className="text-red-400 break-words">{v.error}</p>}
          {v.job?.loadPlan?.ctx && (
            <p className="text-muted-foreground">Device plan: {v.job.loadPlan.placement} · ~{v.job.loadPlan.totalGB} GB · {v.job.loadPlan.ctx.toLocaleString()} ctx · {v.job.loadPlan.headroomPct}% headroom</p>
          )}
          {s && v.job && v.job.completed > 0 && (
            <div className="flex flex-wrap gap-3">
              <span className="flex items-center gap-1"><Gauge className="h-3 w-3" />{s.avgTokensPerSec} tok/s</span>
              {passTotal > 0 && <span className="flex items-center gap-1"><CheckCircle2 className="h-3 w-3" />{s.passed}/{passTotal} checks passed</span>}
              {s.maxTemperature > 0 && <span className="flex items-center gap-1"><Thermometer className="h-3 w-3" />{s.maxTemperature}°C peak</span>}
              {s.throttleRatio !== undefined && <span>throttle ratio {s.throttleRatio}</span>}
            </div>
          )}
          {v.job?.results.map(r => (
            <p key={r.id} className="text-muted-foreground flex items-start gap-1.5">
              {r.error ? <XCircle className="h-3 w-3 text-red-400 mt-0.5" /> : r.passed === false ? <XCircle className="h-3 w-3 text-amber-400 mt-0.5" /> : <CheckCircle2 className="h-3 w-3 text-emerald-400 mt-0.5" />}
              <span><b>{r.id}</b> {r.error ?? r.output.replace(/\s+/g, ' ').slice(0, 90)}</span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

/** Speed in words a non-expert can read (tokens/s are roughly words/s). */
export function speedWords(tps: number): { label: string; tone: string } {
  if (tps >= 30) return { label: 'Very fast', tone: 'text-emerald-400' };
  if (tps >= 15) return { label: 'Fast', tone: 'text-emerald-300' };
  if (tps >= 6) return { label: 'Comfortable', tone: 'text-sky-300' };
  return { label: 'Slow', tone: 'text-amber-300' };
}

/** Why an alternative is worth a look, compared with the best pick. */
function roleOf(o: ScoutOptionLite, best: ScoutOptionLite): string {
  if (o.rank === best.rank) return 'Best pick';
  if (o.tps > best.tps * 1.25 || o.memGB < best.memGB * 0.75) return 'Lighter & faster';
  if ((o.quality ?? 0) > (best.quality ?? 0)) return 'Higher quality';
  if (o.acquisition !== best.acquisition) return o.acquisition === 'download' ? 'Ready to download' : 'Build it yourself';
  return 'Good alternative';
}

function Stars({ n }: { n: number }) {
  return <span className="inline-flex" aria-label={`${n} of 5`}>{[1, 2, 3, 4, 5].map((k) => <Star key={k} className={`h-3 w-3 ${k <= n ? 'fill-amber-300 text-amber-300' : 'text-white/15'}`} />)}</span>;
}

function OptionCard({ o, best, qMin, qMax, chosen, onChoose }: { o: ScoutOptionLite; best: ScoutOptionLite; qMin: number; qMax: number; chosen: boolean; onChoose: () => void }) {
  const [open, setOpen] = useState(false);
  const isBest = o.rank === best.rank;
  const sp = speedWords(o.measured?.tokensPerSec ?? o.tps);
  const stars = qMax > qMin ? 2 + Math.round(((o.quality ?? qMin) - qMin) / (qMax - qMin) * 3) : 4;
  const usedPct = Math.min(100, Math.round((o.memGB / Math.max(o.budgetGB, 0.01)) * 100));
  return (
    <div className={`rounded-xl border p-4 transition-colors ${chosen ? 'border-primary/60 bg-primary/[0.07]' : isBest ? 'border-emerald-400/40 bg-emerald-500/[0.05]' : 'border-white/[0.08] bg-white/[0.02]'}`}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className={`text-[11px] font-semibold uppercase tracking-wider ${isBest ? 'text-emerald-400' : 'text-muted-foreground'}`}>{isBest && '★ '}{roleOf(o, best)}</div>
          <div className="mt-0.5 font-semibold truncate" title={o.modelName}>{o.modelName}</div>
        </div>
        {chosen ? <span className="text-xs text-primary flex items-center gap-1"><CheckCircle2 className="h-3.5 w-3.5" />Chosen</span>
          : <Button size="sm" variant={isBest ? 'default' : 'outline'} className="h-7 text-xs" onClick={onChoose}>Use this</Button>}
      </div>
      {/* Four facts, in plain words */}
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
        <div><dt className="text-muted-foreground flex items-center gap-1">Fits your device <InfoTip text="How much of the memory that is safe to use this model needs. Below 85% leaves room for other apps." /></dt>
          <dd className="mt-1"><div className="h-1.5 rounded-full bg-white/10"><div className={`h-1.5 rounded-full ${usedPct > 85 ? 'bg-amber-400' : 'bg-emerald-400'}`} style={{ width: `${usedPct}%` }} /></div><span className="text-muted-foreground">{o.memGB} of {o.budgetGB} GB</span></dd></div>
        <div><dt className="text-muted-foreground flex items-center gap-1">Speed <InfoTip text={`About ${Math.round(o.measured?.tokensPerSec ?? o.tps)} words per second${o.measured ? ', measured on a real device' : ', estimated'}. Reading speed is about 5.`} /></dt>
          <dd className={`mt-1 font-medium ${sp.tone}`}>{sp.label}{o.measured && <span className="ml-1 text-[10px] text-emerald-400">measured</span>}</dd></div>
        <div><dt className="text-muted-foreground flex items-center gap-1">Answer quality <InfoTip text="Compared with the other options here: bigger and newer models with gentler compression score higher." /></dt>
          <dd className="mt-1"><Stars n={stars} /></dd></div>
        <div><dt className="text-muted-foreground flex items-center gap-1">Get it <InfoTip text="Ready-made files download in minutes. Building it yourself compresses the original model on the server, which takes longer." /></dt>
          <dd className="mt-1">{o.acquisition === 'download' ? `Download ${o.sizeGB} GB` : o.acquisition === 'quantize' ? 'Build on server' : 'Other runtime'}</dd></div>
      </dl>
      {o.warnings.length > 0 && <p className="mt-2 text-xs text-amber-400 flex items-start gap-1"><AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" />{o.warnings[0]}</p>}
      <button onClick={() => setOpen(!open)} className="mt-2 text-[11px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1">
        <ChevronDown className={`h-3 w-3 transition-transform ${open ? 'rotate-180' : ''}`} />Technical details
      </button>
      {open && <p className="mt-1 text-[11px] text-muted-foreground font-mono break-words">{o.quant} · {o.placement} · context {o.ctx} · ~{Math.round(o.tps)} tok/s · margin {o.marginPct}%{o.repo ? ` · ${o.repo}` : ''}{o.reasons.length ? ` · ${o.reasons.join('; ')}` : ''}</p>}
    </div>
  );
}

/** The top three safety-checked options (one best pick), with every other option one click away. */
export function ScoutOptions({ options, current, onChoose }: { options: ScoutOptionLite[]; current: string | null; onChoose: (line: string) => void }) {
  const [all, setAll] = useState(false);
  if (!options.length) return null;
  const sorted = [...options].sort((a, b) => a.rank - b.rank);
  const best = sorted[0];
  const top = sorted.slice(0, 3); const rest = sorted.slice(3);
  const qs = sorted.map((o) => o.quality ?? 0); const qMin = Math.min(...qs); const qMax = Math.max(...qs);
  const isChosen = (o: ScoutOptionLite) => !!current && current.startsWith(o.line.replace(/^RECOMMENDATION:\s*/, '').slice(0, 60));
  const choose = (o: ScoutOptionLite) => onChoose(o.line.replace(/^RECOMMENDATION:\s*/, ''));
  return (
    <div className="space-y-3" data-tour="scout-picks">
      <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider flex items-center gap-1.5">
        Our top {top.length} for this device <InfoTip text="Every option here passed the safety checks for memory, disk and runtime. The best pick balances quality, speed and headroom; the other two are the strongest alternatives." />
      </p>
      <div className="grid gap-3 md:grid-cols-3">
        {top.map((o) => <OptionCard key={o.rank} o={o} best={best} qMin={qMin} qMax={qMax} chosen={isChosen(o)} onChoose={() => choose(o)} />)}
      </div>
      {rest.length > 0 && (
        <div>
          <button onClick={() => setAll(!all)} className="text-xs text-muted-foreground hover:text-foreground inline-flex items-center gap-1">
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${all ? 'rotate-180' : ''}`} />{all ? 'Hide' : 'Show'} {rest.length} more option{rest.length > 1 ? 's' : ''}
          </button>
          {all && (
            <div className="mt-2 space-y-1.5">{rest.map((o) => (
              <div key={o.rank} className={`flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-xs ${isChosen(o) ? 'border-primary/50 bg-primary/5' : 'border-white/[0.06]'}`}>
                <span className="font-medium">{o.modelName}</span>
                <span className="text-muted-foreground">{speedWords(o.measured?.tokensPerSec ?? o.tps).label} · {o.memGB} of {o.budgetGB} GB · {o.acquisition === 'download' ? `${o.sizeGB} GB download` : 'build on server'}</span>
                {!isChosen(o) && <Button size="sm" variant="ghost" className="ml-auto h-6 text-xs" onClick={() => choose(o)}>Use this</Button>}
              </div>))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
