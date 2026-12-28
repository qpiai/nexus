'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { DevicesTabs } from '@/components/section-tabs';
import { Header } from '@/components/header';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Loader2, Play, Square, Thermometer, Gauge, CheckCircle2, XCircle } from 'lucide-react';
import type { DeviceJob, JobSummary } from '@/lib/device-jobs';

interface Device {
  id: string;
  name: string;
  platform: string;
  status: 'online' | 'offline' | 'busy';
  deployedModels: string[];
  metrics?: { cpuUsage: number; memoryUsage: number; temperature: number; tokensPerSec?: number; activeModel?: string };
}

type JobRow = Pick<DeviceJob, 'id' | 'deviceId' | 'kind' | 'model' | 'status' | 'createdAt' | 'finishedAt' | 'error'> & {
  total: number;
  completed: number;
  summary?: JobSummary;
};

const ACTIVE = new Set(['queued', 'dispatched', 'running']);

const PRESETS: Record<string, { label: string; kind: 'prompt' | 'eval'; text: string; repeat: number }> = {
  smoke: {
    label: 'Smoke test',
    kind: 'prompt',
    text: 'Say hello in one sentence.\nExplain what quantization does to an LLM in two sentences.',
    repeat: 1,
  },
  eval: {
    label: 'Mini eval',
    kind: 'eval',
    text: 'What is the capital of France? Answer with one word. => Paris\nWhat is 17 * 3? Answer with just the number. => 51\nName the chemical symbol for gold. => Au\nWhat is the largest planet in our solar system? One word. => Jupiter',
    repeat: 1,
  },
  thermal: {
    label: 'Thermal soak (20×)',
    kind: 'prompt',
    text: 'Write a detailed 200-word explanation of how a transformer neural network works.',
    repeat: 20,
  },
};

function fmtTime(ms?: number) {
  return ms ? new Date(ms).toLocaleTimeString() : '—';
}

export default function RemotePage() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [deviceId, setDeviceId] = useState('');
  const [kind, setKind] = useState<'prompt' | 'eval'>('prompt');
  const [model, setModel] = useState('');
  const [text, setText] = useState(PRESETS.smoke.text);
  const [maxTokens, setMaxTokens] = useState(256);
  const [temperature, setTemperature] = useState(0);
  const [repeat, setRepeat] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [selected, setSelected] = useState<DeviceJob | null>(null);

  const device = useMemo(() => devices.find((d) => d.id === deviceId), [devices, deviceId]);

  const loadDevices = useCallback(async () => {
    try {
      const res = await fetch('/api/mobile/register');
      if (!res.ok) return;
      const data = await res.json();
      setDevices(data.devices || []);
      setDeviceId((cur) => cur || data.devices?.[0]?.id || '');
    } catch { /* ignore */ }
  }, []);

  const loadJobs = useCallback(async () => {
    try {
      const res = await fetch('/api/mobile/jobs');
      if (res.ok) setJobs((await res.json()).jobs || []);
    } catch { /* ignore */ }
  }, []);

  const loadSelected = useCallback(async (id: string) => {
    if (!id) return;
    try {
      const res = await fetch(`/api/mobile/jobs?id=${encodeURIComponent(id)}`);
      if (res.ok) setSelected((await res.json()).job);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    loadDevices();
    loadJobs();
    const t = setInterval(() => { loadDevices(); loadJobs(); }, 4000);
    return () => clearInterval(t);
  }, [loadDevices, loadJobs]);

  // Poll the open job fast while it is running.
  useEffect(() => {
    if (!selectedId) { setSelected(null); return; }
    loadSelected(selectedId);
    const t = setInterval(() => loadSelected(selectedId), 1500);
    return () => clearInterval(t);
  }, [selectedId, loadSelected]);

  const applyPreset = (key: string) => {
    const p = PRESETS[key];
    setKind(p.kind);
    setText(p.text);
    setRepeat(p.repeat);
  };

  const submit = async () => {
    setSubmitting(true);
    setMsg(null);
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    const body: Record<string, unknown> = { deviceId, kind, maxTokens, temperature, repeat };
    if (model.trim()) body.model = model.trim();
    if (kind === 'eval') {
      body.items = lines.map((l, i) => {
        const [prompt, expect] = l.split('=>').map((s) => s.trim());
        return { id: `q${i + 1}`, prompt, expectContains: expect || undefined };
      });
    } else {
      body.prompts = lines;
    }
    try {
      const res = await fetch('/api/mobile/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed');
      setMsg({ ok: true, text: data.message });
      setSelectedId(data.id);
      loadJobs();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Failed' });
    } finally {
      setSubmitting(false);
    }
  };

  const cancel = async (id: string) => {
    await fetch(`/api/mobile/jobs?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    loadJobs();
    loadSelected(id);
  };

  const s = selected?.summary;
  const hot = (s?.maxTemperature ?? 0) >= 85;

  return (
    <>
      <Header title="Remote Eval" subtitle="Run prompts and evals on connected devices from this server" />
      <DevicesTabs />
      <div className="p-4 md:p-6 space-y-6 max-w-6xl mx-auto">
        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>New job</CardTitle>
              <CardDescription>Dispatches over the device&apos;s live connection; queued if it is offline.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap gap-2">
                {Object.entries(PRESETS).map(([k, p]) => (
                  <Button key={k} size="sm" variant="outline" onClick={() => applyPreset(k)}>{p.label}</Button>
                ))}
              </div>

              <label className="block text-xs text-muted-foreground">Device
                <select
                  value={deviceId}
                  onChange={(e) => setDeviceId(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-white/[0.08] bg-[var(--input-bg)] px-3 py-2 text-sm text-foreground"
                >
                  {devices.length === 0 && <option value="">No devices registered</option>}
                  {devices.map((d) => (
                    <option key={d.id} value={d.id}>{d.name} — {d.status}</option>
                  ))}
                </select>
              </label>
              {device?.metrics && (
                <p className="text-xs text-muted-foreground">
                  CPU {device.metrics.cpuUsage}% · RAM {device.metrics.memoryUsage}% ·{' '}
                  {device.metrics.temperature > 0 ? `${device.metrics.temperature}°C` : 'temp n/a'}
                  {device.metrics.activeModel ? ` · model: ${device.metrics.activeModel}` : ' · no model loaded'}
                </p>
              )}

              <div className="flex gap-2">
                {(['prompt', 'eval'] as const).map((k) => (
                  <Button key={k} size="sm" variant={kind === k ? 'default' : 'outline'} onClick={() => setKind(k)}>
                    {k === 'prompt' ? 'Prompts' : 'Eval (with expected answers)'}
                  </Button>
                ))}
              </div>

              <label className="block text-xs text-muted-foreground">Model file on device (optional — uses the loaded model if blank)
                <input
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  list="device-models"
                  placeholder="e.g. qwen3-0.6b-q4_k_m.gguf"
                  className="mt-1 w-full rounded-xl border border-white/[0.08] bg-[var(--input-bg)] px-3 py-2 text-sm text-foreground"
                />
                <datalist id="device-models">
                  {(device?.deployedModels || []).map((m) => <option key={m} value={m} />)}
                </datalist>
              </label>

              <label className="block text-xs text-muted-foreground">
                {kind === 'eval' ? 'One per line:  question => expected substring' : 'One prompt per line'}
                <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={6} className="mt-1" />
              </label>

              <div className="grid grid-cols-3 gap-3">
                <label className="text-xs text-muted-foreground">Max tokens
                  <input type="number" min={1} max={4096} value={maxTokens} onChange={(e) => setMaxTokens(Number(e.target.value))}
                    className="mt-1 w-full rounded-xl border border-white/[0.08] bg-[var(--input-bg)] px-3 py-2 text-sm text-foreground" />
                </label>
                <label className="text-xs text-muted-foreground">Temperature
                  <input type="number" min={0} max={2} step={0.1} value={temperature} onChange={(e) => setTemperature(Number(e.target.value))}
                    className="mt-1 w-full rounded-xl border border-white/[0.08] bg-[var(--input-bg)] px-3 py-2 text-sm text-foreground" />
                </label>
                <label className="text-xs text-muted-foreground">Repeat ×
                  <input type="number" min={1} max={50} value={repeat} onChange={(e) => setRepeat(Number(e.target.value))}
                    className="mt-1 w-full rounded-xl border border-white/[0.08] bg-[var(--input-bg)] px-3 py-2 text-sm text-foreground" />
                </label>
              </div>

              <Button onClick={submit} disabled={submitting || !deviceId || !text.trim()} className="w-full">
                {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                Run on device
              </Button>
              {msg && <p className={`text-xs ${msg.ok ? 'text-emerald-400' : 'text-red-400'}`}>{msg.text}</p>}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Recent jobs</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 max-h-[34rem] overflow-y-auto">
              {jobs.length === 0 && <p className="text-sm text-muted-foreground">No jobs yet.</p>}
              {jobs.map((j) => (
                <button
                  key={j.id}
                  onClick={() => setSelectedId(j.id)}
                  className={`w-full text-left rounded-xl border px-3 py-2 text-sm transition-colors ${
                    j.id === selectedId ? 'border-primary/50 bg-primary/5' : 'border-white/[0.06] hover:bg-accent/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{j.kind} · {j.completed}/{j.total}</span>
                    <span className={`text-xs ${j.status === 'done' ? 'text-emerald-400' : j.status === 'failed' ? 'text-red-400' : ACTIVE.has(j.status) ? 'text-cyan-400' : 'text-muted-foreground'}`}>
                      {j.status}
                    </span>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {devices.find((d) => d.id === j.deviceId)?.name || j.deviceId.slice(0, 8)} · {fmtTime(j.createdAt)}
                    {j.summary && j.summary.avgTokensPerSec > 0 ? ` · ${j.summary.avgTokensPerSec} tok/s` : ''}
                  </div>
                </button>
              ))}
            </CardContent>
          </Card>
        </div>

        {selected && (
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between gap-3">
                <div>
                  <CardTitle>Job {selected.id.slice(0, 8)} — {selected.status}</CardTitle>
                  <CardDescription>
                    {selected.results.length}/{selected.items.length} done
                    {selected.model ? ` · ${selected.model}` : ''}
                    {selected.error ? ` · ${selected.error}` : ''}
                  </CardDescription>
                </div>
                {ACTIVE.has(selected.status) && (
                  <Button size="sm" variant="destructive" onClick={() => cancel(selected.id)}>
                    <Square className="h-3.5 w-3.5" /> Cancel
                  </Button>
                )}
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {s && (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
                  <div className="rounded-xl border border-white/[0.06] p-3">
                    <div className="text-xs text-muted-foreground flex items-center gap-1"><Gauge className="h-3 w-3" /> Avg tok/s</div>
                    <div className="text-lg font-semibold">{s.avgTokensPerSec}</div>
                    <div className="text-xs text-muted-foreground">min {s.minTokensPerSec}</div>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] p-3">
                    <div className="text-xs text-muted-foreground">Latency p50 / p95</div>
                    <div className="text-lg font-semibold">{(s.p50LatencyMs / 1000).toFixed(1)}s / {(s.p95LatencyMs / 1000).toFixed(1)}s</div>
                  </div>
                  <div className={`rounded-xl border p-3 ${hot ? 'border-red-500/50' : 'border-white/[0.06]'}`}>
                    <div className="text-xs text-muted-foreground flex items-center gap-1"><Thermometer className="h-3 w-3" /> Peak temp</div>
                    <div className="text-lg font-semibold">{s.maxTemperature > 0 ? `${s.maxTemperature}°C` : 'n/a'}</div>
                    <div className="text-xs text-muted-foreground">avg CPU {s.avgCpuUsage}%</div>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] p-3">
                    <div className="text-xs text-muted-foreground">{s.passed !== undefined ? 'Eval pass rate' : 'Throttle ratio'}</div>
                    <div className="text-lg font-semibold">
                      {s.passed !== undefined
                        ? `${s.passed}/${s.passed + (s.failed ?? 0)}`
                        : s.throttleRatio !== undefined ? s.throttleRatio : 'n/a'}
                    </div>
                    {s.throttleRatio !== undefined && s.passed === undefined && (
                      <div className={`text-xs ${s.throttleRatio < 0.85 ? 'text-amber-400' : 'text-muted-foreground'}`}>
                        {s.throttleRatio < 0.85 ? 'speed dropped — likely throttling' : 'stable (last third ÷ first third)'}
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="text-left text-muted-foreground">
                    <tr>
                      <th className="py-2 pr-3">Item</th><th className="pr-3">tok/s</th><th className="pr-3">TTFT</th>
                      <th className="pr-3">Latency</th><th className="pr-3">Tokens</th><th className="pr-3">CPU</th>
                      <th className="pr-3">Temp</th><th className="pr-3">Check</th><th>Output</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.results.map((r, i) => {
                      const item = selected.items.find((it) => it.id === r.id);
                      return (
                        <tr key={`${r.id}-${i}`} className="border-t border-white/[0.06] align-top">
                          <td className="py-2 pr-3 font-mono" title={item?.prompt}>{r.id}</td>
                          <td className="pr-3">{r.tokensPerSec}</td>
                          <td className="pr-3">{r.timeToFirstTokenMs != null ? `${r.timeToFirstTokenMs}ms` : '—'}</td>
                          <td className="pr-3">{(r.latencyMs / 1000).toFixed(1)}s</td>
                          <td className="pr-3">{r.completionTokens}</td>
                          <td className="pr-3">{r.cpuUsage}%</td>
                          <td className="pr-3">{r.temperature > 0 ? `${r.temperature}°C` : '—'}</td>
                          <td className="pr-3">
                            {r.error ? <XCircle className="h-4 w-4 text-red-400" />
                              : r.passed === undefined ? '—'
                              : r.passed ? <CheckCircle2 className="h-4 w-4 text-emerald-400" /> : <XCircle className="h-4 w-4 text-red-400" />}
                          </td>
                          <td className="max-w-md whitespace-pre-wrap break-words text-muted-foreground">
                            {r.error ? <span className="text-red-400">{r.error}</span> : r.output.slice(0, 400)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </>
  );
}
