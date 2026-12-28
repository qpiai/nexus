'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { CheckCircle2, Download, Loader2, MessageSquare, Rocket, ShieldCheck, XCircle } from 'lucide-react';

export interface DownloadSpec {
  label: string;
  repo: string;
  file: string;
  sizeGB: number;
  /** Also fetch the vision add-on (projector) so the model can see images. */
  withProjector?: boolean;
}

/** Parses "DOWNLOAD <label> GGUF from <owner/repo>/<file.gguf> (<size> GB)" from a recommendation line. */
export function parseDownloadRecommendation(rec: string | null): DownloadSpec | null {
  if (!rec) return null;
  const m = /^DOWNLOAD\s+(.+?)\s+GGUF from ([A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*)\/(\S+?\.gguf)\s+\(([\d.]+) GB\)/i.exec(rec.trim());
  return m ? { label: m[1], repo: m[2], file: m[3], sizeGB: Number(m[4]), withProjector: /\)\s*with vision\b/i.test(rec) } : null;
}

interface Job {
  id: string;
  status: 'queued' | 'downloading' | 'verifying' | 'done' | 'failed' | 'cancelled';
  bytesDone: number;
  bytesTotal: number;
  error?: string;
  modelFile?: string;
}

export function ScoutDownload({ spec }: { spec: DownloadSpec }) {
  const router = useRouter();
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);

  const poll = (id: string) => {
    if (timer.current) clearInterval(timer.current);
    timer.current = setInterval(async () => {
      try {
        const res = await fetch(`/api/scout/download?id=${encodeURIComponent(id)}`);
        if (!res.ok) return;
        const { job: j } = await res.json();
        setJob(j);
        if (['done', 'failed', 'cancelled'].includes(j.status) && timer.current) clearInterval(timer.current);
      } catch { /* keep polling */ }
    }, 1500);
  };

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      const res = await fetch('/api/scout/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: spec.repo, file: spec.file, withProjector: spec.withProjector === true }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Download failed to start');
      setJob(data.job);
      if (data.job.status !== 'done') poll(data.job.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  const cancel = async () => {
    if (!job) return;
    await fetch(`/api/scout/download?id=${encodeURIComponent(job.id)}`, { method: 'DELETE' });
  };

  const pct = job && job.bytesTotal ? Math.min(100, Math.round((job.bytesDone / job.bytesTotal) * 100)) : 0;
  const active = job && (job.status === 'downloading' || job.status === 'verifying' || job.status === 'queued');

  return (
    <div className="rounded-xl border border-white/[0.06] p-5 space-y-4 animate-fade-in-up">
      <div className="flex items-start gap-3">
        <div className="h-10 w-10 rounded-xl bg-emerald-500/10 flex items-center justify-center shrink-0">
          <Download className="h-5 w-5 text-emerald-400" />
        </div>
        <div className="min-w-0">
          <p className="text-sm font-semibold">Ready-made build — no quantization needed</p>
          <p className="text-xs text-muted-foreground break-all">{spec.repo}/{spec.file} · {spec.sizeGB} GB</p>
          <p className="text-[11px] text-muted-foreground mt-1 flex items-center gap-1">
            <ShieldCheck className="h-3 w-3" /> Pinned to a specific commit and checked against its published SHA-256 before use.
          </p>
        </div>
      </div>

      {!job && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={start} disabled={starting} className="nexus-gradient border-0 text-white">
            {starting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Download className="h-4 w-4 mr-2" />}
            Download ({spec.sizeGB} GB)
          </Button>
          <a className="text-xs text-muted-foreground underline self-center" href={`https://huggingface.co/${spec.repo}`} target="_blank" rel="noreferrer">
            View on Hugging Face
          </a>
        </div>
      )}

      {job && active && (
        <div className="space-y-2">
          <div className="h-2 w-full rounded-full bg-white/[0.06] overflow-hidden">
            <div className="h-full nexus-gradient transition-all" style={{ width: `${pct}%` }} />
          </div>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{job.status === 'verifying' ? 'Verifying SHA-256…' : `${(job.bytesDone / 1e9).toFixed(2)} / ${(job.bytesTotal / 1e9).toFixed(2)} GB (${pct}%)`}</span>
            <Button size="sm" variant="ghost" onClick={cancel}>Cancel</Button>
          </div>
        </div>
      )}

      {job?.status === 'done' && (
        <div className="space-y-3">
          <p className="text-sm text-emerald-400 flex items-center gap-2"><CheckCircle2 className="h-4 w-4" /> Downloaded and verified: {job.modelFile}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => router.push('/chat')}><MessageSquare className="h-4 w-4 mr-1.5" />Chat with it</Button>
            <Button size="sm" variant="outline" onClick={() => router.push('/deploy')}><Rocket className="h-4 w-4 mr-1.5" />Deploy to a device</Button>
          </div>
        </div>
      )}

      {(job?.status === 'failed' || job?.status === 'cancelled' || error) && (
        <div className="space-y-2">
          <p className="text-sm text-red-400 flex items-start gap-2 break-words">
            <XCircle className="h-4 w-4 shrink-0 mt-0.5" /> {error ?? (job?.status === 'cancelled' ? 'Download cancelled.' : job?.error)}
          </p>
          <Button size="sm" variant="outline" onClick={() => { setJob(null); setError(null); }}>Try again</Button>
        </div>
      )}
    </div>
  );
}
