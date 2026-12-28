'use client';

import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { InfoTip } from '@/components/ui/info-tip';
import {
  Sparkles, Loader2, AlertCircle, Trash2, Download, Save, ArrowLeft, X, Wand2, Search, Plus,
  Square, Rocket, CheckCircle2, ChevronLeft, ChevronRight, RotateCcw, Clock, FileJson, MessageSquare, FileText,
} from 'lucide-react';
import { SYNTHETIC_DATA_PRESETS, SYNTHETIC_SAMPLE_COUNTS } from '@/lib/constants';
import type { AlpacaSample, ShareGPTSample, SyntheticSample, SyntheticFormat } from '@/lib/types';
import { useNotifications } from '@/components/notifications';
import {
  createSSEParser, previewText, sampleIssues, datasetStats, estimateSeconds, humanDuration, removeIndexes,
  saveDraft, loadDraft, clearDraft, postJSONWithRetry, type Draft,
} from '@/lib/dataset-studio';

type Step = 'configure' | 'generating' | 'review';

export interface StudioSaveOptions { train: boolean }

interface Props {
  onSave: (datasetPath: string, name: string, format: string, samples: number, opts: StudioSaveOptions) => void;
  onClose: () => void;
  /** Why "Save & start training" cannot start right now (e.g. "Pick a model first"); shown as a hint. */
  trainBlocker?: string;
  /** Open an existing dataset straight in the studio (review screen) instead of the set-up screen. */
  initial?: { samples: SyntheticSample[]; format: SyntheticFormat; name?: string };
}

interface Notice { reason: string; message: string; partial: boolean }

const isAlpaca = (s: SyntheticSample): s is AlpacaSample => 'instruction' in s;
const asObj = (s: SyntheticSample) => s as unknown as Record<string, unknown>;
const COUNT_HINT: Record<number, string> = { 10: 'Quick test', 25: 'Good start', 50: 'Solid', 100: 'Strong', 250: 'Large', 500: 'Very large' };

const FORMAT_CARDS: { id: SyntheticFormat; name: string; icon: typeof FileText; blurb: string; tip: string }[] = [
  { id: 'alpaca', name: 'Question → Answer', icon: FileText, blurb: 'One question, one answer. Best for most things.',
    tip: 'Also called "Alpaca" format: each example has an instruction, optional extra context, and the answer you want the model to give.' },
  { id: 'sharegpt', name: 'Conversations', icon: MessageSquare, blurb: 'Back-and-forth chats with several turns.',
    tip: 'Also called "ShareGPT" format: each example is a short chat between a person and the AI. Use it to teach a chatty style.' },
];

function Overlay({ children, full, label, onEsc }: { children: React.ReactNode; full?: boolean; label: string; onEsc?: () => void }) {
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && onEsc) onEsc(); };
    window.addEventListener('keydown', key);
    return () => { document.body.style.overflow = prev; window.removeEventListener('keydown', key); };
  }, [onEsc]);
  const node = (
    <div role="dialog" aria-modal="true" aria-label={label}
      className={`fixed inset-0 z-[60] ${full ? 'bg-background' : 'bg-black/60 backdrop-blur-sm p-3 sm:p-6 flex items-center justify-center'}`}>
      {full ? children : (
        <div className="w-full max-w-2xl max-h-[94vh] overflow-y-auto rounded-2xl border border-white/10 bg-card shadow-2xl">{children}</div>
      )}
    </div>
  );
  // Rendered on <body> so no animated/transformed ancestor on the page can shrink or offset the "full screen".
  return typeof document !== 'undefined' ? createPortal(node, document.body) : node;
}

export function SyntheticDataEditor({ onSave, onClose, trainBlocker, initial }: Props) {
  const { addNotification } = useNotifications();

  const [step, setStep] = useState<Step>(initial?.samples?.length ? 'review' : 'configure');

  // Set-up
  const [preset, setPreset] = useState('general-assistant');
  const [topic, setTopic] = useState('');
  const [customPrompt, setCustomPrompt] = useState('');
  const [format, setFormat] = useState<SyntheticFormat>(initial?.format ?? 'alpaca');
  const [count, setCount] = useState(25);
  const [datasetName, setDatasetName] = useState(initial?.name ?? '');

  // Generating
  const [generating, setGenerating] = useState(false);
  const [progressMsg, setProgressMsg] = useState('');
  const [waitLeft, setWaitLeft] = useState<number | null>(null);
  const [genError, setGenError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [target, setTarget] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const startedAt = useRef(0);
  const [elapsed, setElapsed] = useState(0);

  // Review
  const [samples, setSamples] = useState<SyntheticSample[]>(initial?.samples ?? []);
  const [active, setActive] = useState(0);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [query, setQuery] = useState('');
  const [mobileView, setMobileView] = useState<'list' | 'edit'>('list');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);

  const [draft, setDraft] = useState<Draft | null>(null);

  useEffect(() => { setDraft(loadDraft()); }, []);

  useEffect(() => {
    const p = SYNTHETIC_DATA_PRESETS.find((x) => x.id === preset);
    if (p && p.id !== 'custom') setTopic(p.name);
  }, [preset]);

  // The unsaved dataset is kept on this device so a failed save, a reload or a server restart never loses it.
  useEffect(() => {
    if (step !== 'review' || samples.length === 0) return;
    const t = setTimeout(() => saveDraft({ format, name: datasetName, samples: samples as unknown as Record<string, unknown>[], at: Date.now() }), 400);
    return () => clearTimeout(t);
  }, [samples, step, format, datasetName]);

  useEffect(() => {
    if (!generating) return;
    const t = setInterval(() => setElapsed(Math.round((Date.now() - startedAt.current) / 1000)), 1000);
    return () => clearInterval(t);
  }, [generating]);

  const effectiveTopic = () => (preset === 'custom'
    ? customPrompt || topic
    : `${SYNTHETIC_DATA_PRESETS.find((p) => p.id === preset)?.systemPrompt || ''}\n\nSpecific topic: ${topic}`);

  const generate = useCallback(async (more?: number) => {
    const topicText = effectiveTopic();
    if (!topicText.trim()) return;
    const base: SyntheticSample[] = more ? samples : [];
    const ask = more ?? count;

    setStep('generating');
    setGenerating(true);
    setProgressMsg('Starting…');
    setWaitLeft(null);
    setGenError(null);
    setNotice(null);
    setSaveError(null);
    setMoreOpen(false);
    setTarget(base.length + ask);
    startedAt.current = Date.now();
    setElapsed(0);
    if (!more) { setSamples([]); setSelected(new Set()); setActive(0); }

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const collected: SyntheticSample[] = [...base];
    let gotComplete = false;
    let hardError: string | null = null;

    try {
      const res = await fetch('/api/finetune/generate-synthetic', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({
          config: { topic: topicText, format, count: ask, preset: preset !== 'custom' ? preset : undefined, customPrompt: preset === 'custom' ? customPrompt : undefined },
          existing: more ? base.slice(-200) : undefined,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({} as { error?: string }));
        throw new Error(res.status === 401 ? 'Your session expired — please sign in again.' : err.error || `Server error (${res.status})`);
      }
      const reader = res.body?.getReader();
      if (!reader) throw new Error('No response from the server');
      const decoder = new TextDecoder();
      const parser = createSSEParser((event, raw) => {
        const data = raw as Record<string, unknown>;
        if (event === 'sample') {
          collected.push(data.sample as SyntheticSample);
          setSamples([...collected]);
        } else if (event === 'progress') {
          setProgressMsg(String(data.message || ''));
          setWaitLeft(typeof data.waiting === 'number' ? data.waiting : null);
        } else if (event === 'complete') {
          gotComplete = true;
          setWaitLeft(null);
          setNotice({ reason: String(data.reason || 'done'), message: String(data.message || ''), partial: !!data.partial });
        } else if (event === 'error') {
          hardError = String(data.message || 'Generation failed');
        }
      });
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.end();
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        setNotice({ reason: 'cancelled', message: `Stopped. Your ${collected.length} samples are kept.`, partial: true });
        gotComplete = true;
      } else {
        hardError = (err as Error).message;
      }
    } finally {
      setGenerating(false);
      setWaitLeft(null);
      abortRef.current = null;
    }

    if (collected.length > 0) {
      setSamples([...collected]);
      if (!gotComplete) {
        setNotice({ reason: 'error', message: `The connection dropped at ${collected.length} samples${hardError ? ` (${hardError})` : ''}. Your samples are kept.`, partial: true });
      }
      setActive(more ? base.length : 0);
      setStep('review');
      addNotification(gotComplete ? 'success' : 'warning', 'Data ready', `${collected.length} samples ready to review`);
    } else {
      setGenError(hardError || 'No samples were generated. Try a more specific topic.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset, topic, customPrompt, format, count, samples, addNotification]);

  const stop = () => abortRef.current?.abort();

  // ---- editing ----
  const update = (i: number, fn: (s: SyntheticSample) => SyntheticSample) =>
    setSamples((prev) => prev.map((s, k) => (k === i ? fn(s) : s)));
  const setField = (i: number, field: 'instruction' | 'input' | 'output', value: string) =>
    update(i, (s) => ({ ...(s as AlpacaSample), [field]: value }));
  const setTurn = (i: number, t: number, patch: Partial<{ from: string; value: string }>) =>
    update(i, (s) => {
      const c = [...(s as ShareGPTSample).conversations];
      c[t] = { ...c[t], ...patch } as ShareGPTSample['conversations'][number];
      return { conversations: c };
    });
  const addTurn = (i: number) => update(i, (s) => {
    const c = (s as ShareGPTSample).conversations;
    return { conversations: [...c, { from: c[c.length - 1]?.from === 'human' ? 'gpt' : 'human', value: '' } as ShareGPTSample['conversations'][number]] };
  });
  const removeTurn = (i: number, t: number) => update(i, (s) => ({ conversations: (s as ShareGPTSample).conversations.filter((_, k) => k !== t) }));

  const removeMany = (idx: Set<number>) => {
    const r = removeIndexes(samples, idx, active);
    setSamples(r.items);
    setActive(r.active);
    setSelected(new Set());
    if (r.items.length === 0) setStep('configure');
  };
  const addBlank = () => {
    const blank: SyntheticSample = format === 'alpaca'
      ? { instruction: '', input: '', output: '' }
      : { conversations: [{ from: 'human', value: '' }, { from: 'gpt', value: '' }] as ShareGPTSample['conversations'] };
    setSamples((p) => [...p, blank]);
    setActive(samples.length);
    setMobileView('edit');
  };

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return samples.map((s, i) => ({ s, i })).filter(({ s }) => !q || JSON.stringify(s).toLowerCase().includes(q));
  }, [samples, query]);
  const stats = useMemo(() => datasetStats(samples as unknown as Record<string, unknown>[], format), [samples, format]);

  const exportData = (type: 'json' | 'jsonl') => {
    const content = type === 'jsonl' ? samples.map((s) => JSON.stringify(s)).join('\n') : JSON.stringify(samples, null, 2);
    const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url; a.download = `${datasetName || 'synthetic_data'}.${type}`; a.click();
    URL.revokeObjectURL(url);
  };

  const save = async (train: boolean) => {
    if (samples.length === 0) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await postJSONWithRetry('/api/finetune/save-synthetic', { samples, format, name: datasetName || undefined });
      if (!res.ok) {
        const err = await res.json().catch(() => ({} as { error?: string }));
        throw new Error(res.status === 401 ? 'Your session expired — please sign in again.' : err.error || `Save failed (${res.status})`);
      }
      const result = await res.json();
      clearDraft();
      addNotification('success', 'Dataset saved', `${result.name} — ${result.samples} samples`);
      onSave(result.path, result.name, result.format, result.samples, { train });
    } catch (e) {
      setSaveError(`${(e as Error).message}. Nothing is lost — your dataset is kept on this device. Press save to try again.`);
    } finally {
      setSaving(false);
    }
  };

  const restoreDraft = () => {
    if (!draft) return;
    setFormat(draft.format);
    setDatasetName(draft.name || '');
    setSamples(draft.samples as unknown as SyntheticSample[]);
    setActive(0);
    setNotice(null);
    setStep('review');
  };

  const close = () => { abortRef.current?.abort(); onClose(); };

  // ======================= SET-UP =======================
  if (step === 'configure') {
    const secs = estimateSeconds(count, format);
    return (
      <Overlay label="Create training data" onEsc={close}>
        <div className="p-5 sm:p-6 space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="h-11 w-11 rounded-2xl bg-gradient-to-br from-violet-500/30 to-fuchsia-500/10 flex items-center justify-center"><Wand2 className="h-5 w-5 text-violet-300" /></div>
              <div>
                <h2 className="text-lg font-bold leading-tight">Create training data with AI</h2>
                <p className="text-xs text-muted-foreground">Tell us what your model should be good at. We write the examples.</p>
              </div>
            </div>
            <button aria-label="Close" onClick={close} className="rounded-lg p-1.5 text-muted-foreground hover:bg-white/5 hover:text-foreground"><X className="h-4 w-4" /></button>
          </div>

          {draft && (
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-sm">
              <RotateCcw className="h-4 w-4 text-amber-400 shrink-0" />
              <span className="flex-1 min-w-[12rem]">You have an unsaved dataset from earlier ({draft.samples.length} samples).</span>
              <Button size="sm" onClick={restoreDraft}>Open it</Button>
              <Button size="sm" variant="ghost" onClick={() => { clearDraft(); setDraft(null); }}>Discard</Button>
            </div>
          )}

          <section>
            <h3 className="mb-2 text-sm font-semibold">1 · What is it for?</h3>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {SYNTHETIC_DATA_PRESETS.map((p) => (
                <button key={p.id} onClick={() => setPreset(p.id)} aria-pressed={preset === p.id}
                  className={`text-left rounded-xl border p-3 transition-all ${preset === p.id ? 'border-violet-400/50 bg-violet-500/10 shadow-sm' : 'border-white/[0.07] hover:border-white/20 hover:bg-white/[0.03]'}`}>
                  <p className={`text-sm font-semibold ${preset === p.id ? 'text-violet-300' : ''}`}>{p.name}</p>
                  <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground line-clamp-2">{p.description}</p>
                </button>
              ))}
            </div>
            <div className="mt-3 space-y-2">
              <label className="block text-xs font-medium text-muted-foreground" htmlFor="syn-topic">Topic <span className="font-normal">(be specific — it makes the data better)</span></label>
              <Input id="syn-topic" placeholder="e.g. Python for data science beginners, refund questions for a shoe shop…" value={topic} onChange={(e) => setTopic(e.target.value)} />
              {preset === 'custom' && (
                <Textarea aria-label="Your instructions" placeholder="Describe exactly what kind of examples you want…" value={customPrompt} onChange={(e) => setCustomPrompt(e.target.value)} className="min-h-[90px]" />
              )}
            </div>
          </section>

          <section>
            <h3 className="mb-2 text-sm font-semibold">2 · What should the examples look like? <InfoTip text="Most people should keep “Question → Answer” (also called Alpaca format): an instruction and the answer you want. Pick “Conversations” (ShareGPT format) to teach a chatty back-and-forth style." /></h3>
            <div className="grid sm:grid-cols-2 gap-2">
              {FORMAT_CARDS.map((f) => (
                <button key={f.id} onClick={() => setFormat(f.id)} aria-pressed={format === f.id}
                  className={`flex items-start gap-3 rounded-xl border p-3 text-left transition-all ${format === f.id ? 'border-primary/50 bg-primary/10' : 'border-white/[0.07] hover:border-white/20 hover:bg-white/[0.03]'}`}>
                  <f.icon className={`mt-0.5 h-5 w-5 shrink-0 ${format === f.id ? 'text-primary' : 'text-muted-foreground'}`} />
                  <span><span className="block text-sm font-semibold">{f.name}</span><span className="text-[11px] leading-snug text-muted-foreground">{f.blurb}</span></span>
                </button>
              ))}
            </div>
          </section>

          <section>
            <h3 className="mb-2 text-sm font-semibold">3 · How many? <InfoTip text="More examples usually means a better result, but 25–100 is plenty to see a difference. You can always add more later." /></h3>
            <div className="grid grid-cols-3 sm:grid-cols-6 gap-2" role="group" aria-label="Number of examples">
              {SYNTHETIC_SAMPLE_COUNTS.map((n) => (
                <button key={n} onClick={() => setCount(n)} aria-pressed={count === n}
                  className={`rounded-xl border px-2 py-2.5 text-center transition-all ${count === n ? 'border-emerald-400/50 bg-emerald-500/10' : 'border-white/[0.07] hover:border-white/20'}`}>
                  <span className={`block text-base font-bold ${count === n ? 'text-emerald-300' : ''}`}>{n}</span>
                  <span className="block text-[10px] text-muted-foreground">{COUNT_HINT[n]}</span>
                </button>
              ))}
            </div>
            <p className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground">
              <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>Takes {humanDuration(secs)}. Free AI plans have limits — if we hit one we simply wait and carry on, and nothing already written is ever lost.</span>
            </p>
          </section>

          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground" htmlFor="syn-name">Name <span className="font-normal">(optional)</span></label>
            <Input id="syn-name" placeholder={`my_${format === 'alpaca' ? 'qa' : 'chat'}_data`} value={datasetName} onChange={(e) => setDatasetName(e.target.value)} />
          </div>

          <Button size="lg" className="w-full h-12 nexus-gradient border-0 text-white text-base" onClick={() => generate()} disabled={!topic.trim() && preset !== 'custom'}>
            <Sparkles className="mr-2 h-4 w-4" /> Create {count} examples
          </Button>
        </div>
      </Overlay>
    );
  }

  // ======================= GENERATING =======================
  if (step === 'generating') {
    const have = samples.length;
    const pct = Math.max(target ? have / target : 0, generating ? 0.03 : 0);
    const latest = samples.slice(-3).reverse();
    return (
      <Overlay label="Creating your data">
        <div className="p-6 sm:p-7 space-y-5">
          <div className="flex items-center gap-4">
            <div className={`h-12 w-12 rounded-2xl flex items-center justify-center ${genError ? 'bg-red-500/15' : 'bg-violet-500/15'}`}>
              {genError ? <AlertCircle className="h-5 w-5 text-red-400" /> : <Loader2 className="h-5 w-5 animate-spin text-violet-300" />}
            </div>
            <div className="min-w-0">
              <h2 className="text-lg font-bold">{genError ? "That didn't work" : waitLeft ? 'Taking a short breather…' : 'Writing your examples…'}</h2>
              <p className="truncate text-xs text-muted-foreground" aria-live="polite">{genError ? 'Nothing was lost.' : progressMsg}</p>
            </div>
          </div>

          <div>
            <div className="flex items-end justify-between">
              <span className="text-3xl font-bold tabular-nums">{have}<span className="text-lg font-medium text-muted-foreground"> / {target}</span></span>
              <span className="text-xs text-muted-foreground tabular-nums">{elapsed}s</span>
            </div>
            <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={Math.round(pct * 100)} aria-valuemin={0} aria-valuemax={100}>
              <div className="h-full rounded-full transition-all duration-500" style={{ width: `${pct * 100}%`, background: genError ? 'var(--destructive)' : waitLeft ? '#f59e0b' : 'linear-gradient(90deg, var(--primary), #a78bfa)' }} />
            </div>
          </div>

          {waitLeft ? (
            <div className="flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-sm" role="status">
              <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <div>
                <p className="font-medium text-amber-300">The AI service asked us to slow down — resuming in {waitLeft}s</p>
                <p className="text-xs text-muted-foreground">This is a normal limit on free plans. Your {have} samples are safe. You can also stop now and keep them.</p>
              </div>
            </div>
          ) : null}

          {latest.length > 0 && !genError && (
            <div className="space-y-1.5 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Latest</p>
              {latest.map((s, i) => (
                <p key={i} className="line-clamp-1 text-xs text-muted-foreground"><span className="text-primary">•</span> {previewText(asObj(s), format)}</p>
              ))}
            </div>
          )}

          {genError ? (
            <div className="space-y-3 text-center">
              <p className="text-sm text-destructive">{genError}</p>
              <div className="flex justify-center gap-2">
                <Button variant="outline" onClick={() => { setStep('configure'); setGenError(null); }}><ArrowLeft className="mr-1 h-4 w-4" /> Back</Button>
                <Button onClick={() => generate()}><RotateCcw className="mr-1 h-4 w-4" /> Try again</Button>
              </div>
            </div>
          ) : (
            <Button variant="outline" className="w-full" onClick={stop} disabled={!generating}>
              <Square className="mr-2 h-3.5 w-3.5" /> {have > 0 ? `Stop and keep ${have}` : 'Cancel'}
            </Button>
          )}
        </div>
      </Overlay>
    );
  }

  // ======================= REVIEW (full screen) =======================
  const cur = samples[active];
  const remaining = Math.max(0, target - samples.length);
  const curIssues = cur ? sampleIssues(asObj(cur), format) : [];

  return (
    <Overlay full label="Dataset Studio" onEsc={close}>
      <div className="flex h-full flex-col">
        {/* Header */}
        <header className="flex flex-wrap items-center gap-3 border-b border-white/[0.08] px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-xl bg-gradient-to-br from-emerald-500/30 to-emerald-500/5 flex items-center justify-center"><FileJson className="h-4 w-4 text-emerald-300" /></div>
            <div>
              <h2 className="text-sm font-bold leading-tight">Dataset Studio</h2>
              <p className="text-[11px] text-muted-foreground">{stats.total} examples · about {stats.avgWords} words each{stats.flagged ? <span className="text-amber-400"> · {stats.flagged} need a look</span> : <span className="text-emerald-400"> · all look good</span>}</p>
            </div>
          </div>
          <Input aria-label="Dataset name" placeholder="Name your dataset" value={datasetName} onChange={(e) => setDatasetName(e.target.value)} className="h-9 max-w-[16rem] flex-1 min-w-[9rem]" />
          <div className="ml-auto flex items-center gap-1">
            <Button variant="ghost" size="sm" onClick={() => setStep('configure')}><ArrowLeft className="mr-1 h-3.5 w-3.5" /> New</Button>
            <button aria-label="Close" onClick={close} className="rounded-lg p-2 text-muted-foreground hover:bg-white/5 hover:text-foreground"><X className="h-4 w-4" /></button>
          </div>
        </header>

        {notice?.partial && (
          <div role="status" className="flex flex-wrap items-center gap-3 border-b border-amber-500/20 bg-amber-500/10 px-4 py-2.5 text-sm sm:px-6">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-400" />
            <span className="flex-1 min-w-[14rem] text-amber-100/90">{notice.message}</span>
            {remaining > 0 && <Button size="sm" onClick={() => generate(remaining)}><Sparkles className="mr-1 h-3.5 w-3.5" /> Generate the remaining {remaining}</Button>}
            <button aria-label="Dismiss" onClick={() => setNotice(null)} className="text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>
          </div>
        )}

        {/* Body */}
        <div className="flex min-h-0 flex-1 md:grid md:grid-cols-[minmax(300px,400px)_1fr]">
          {/* List */}
          <aside className={`${mobileView === 'list' ? 'flex' : 'hidden'} md:flex w-full min-h-0 flex-col border-r border-white/[0.08]`}>
            <div className="space-y-2 border-b border-white/[0.06] p-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input aria-label="Search examples" placeholder="Search examples…" value={query} onChange={(e) => setQuery(e.target.value)} className="h-9 pl-9" />
              </div>
              <div className="flex items-center gap-2 text-xs">
                <label className="flex cursor-pointer items-center gap-1.5 text-muted-foreground">
                  <input type="checkbox" className="accent-primary" aria-label="Select all"
                    checked={selected.size === samples.length && samples.length > 0}
                    onChange={() => setSelected(selected.size === samples.length ? new Set() : new Set(samples.map((_, i) => i)))} />
                  {selected.size ? `${selected.size} selected` : 'Select all'}
                </label>
                {selected.size > 0 && (
                  <Button size="sm" variant="outline" className="h-7 border-red-500/30 px-2 text-xs text-red-400" onClick={() => removeMany(selected)}>
                    <Trash2 className="mr-1 h-3 w-3" /> Delete {selected.size}
                  </Button>
                )}
                <Button size="sm" variant="ghost" className="ml-auto h-7 px-2 text-xs" onClick={addBlank}><Plus className="mr-1 h-3 w-3" /> Add</Button>
              </div>
            </div>
            <div role="listbox" aria-label="Examples" className="min-h-0 flex-1 overflow-y-auto"
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(samples.length - 1, a + 1)); }
                if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
                if (e.key === 'Delete') { e.preventDefault(); removeMany(new Set([active])); }
              }}>
              {shown.length === 0 && <p className="p-6 text-center text-sm text-muted-foreground">No examples match “{query}”.</p>}
              {shown.map(({ s, i }) => {
                const issues = sampleIssues(asObj(s), format);
                return (
                  <div key={i} role="option" aria-selected={i === active} tabIndex={i === active ? 0 : -1}
                    onClick={() => { setActive(i); setMobileView('edit'); }}
                    className={`flex cursor-pointer items-start gap-2.5 border-b border-white/[0.04] px-3 py-2.5 transition-colors ${i === active ? 'bg-primary/10' : 'hover:bg-white/[0.03]'}`}>
                  <input type="checkbox" aria-label={`Select example ${i + 1}`} className="mt-1 accent-primary" checked={selected.has(i)}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => setSelected((p) => { const n = new Set(p); if (n.has(i)) n.delete(i); else n.add(i); return n; })} />
                    <span className="mt-0.5 w-6 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground/60">{i + 1}</span>
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-2 text-[13px] leading-snug">{previewText(asObj(s), format) || <em className="text-muted-foreground">(empty)</em>}</span>
                      {issues.length > 0 && <span className="mt-0.5 block text-[11px] text-amber-400">⚠ {issues[0]}</span>}
                    </span>
                  </div>
                );
              })}
            </div>
          </aside>

          {/* Editor */}
          <main className={`${mobileView === 'edit' ? 'flex' : 'hidden'} md:flex min-h-0 w-full flex-col`}>
            {cur ? (
              <>
                <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-2.5">
                  <button className="md:hidden flex items-center gap-1 text-sm text-primary" onClick={() => setMobileView('list')}><ChevronLeft className="h-4 w-4" /> All</button>
                  <span className="text-sm font-semibold">Example {active + 1} <span className="font-normal text-muted-foreground">of {samples.length}</span></span>
                  <div className="ml-auto flex items-center gap-1">
                    <Button size="sm" variant="ghost" aria-label="Previous example" disabled={active === 0} onClick={() => setActive(active - 1)}><ChevronLeft className="h-4 w-4" /></Button>
                    <Button size="sm" variant="ghost" aria-label="Next example" disabled={active >= samples.length - 1} onClick={() => setActive(active + 1)}><ChevronRight className="h-4 w-4" /></Button>
                    <Button size="sm" variant="ghost" aria-label="Delete this example" className="text-red-400 hover:text-red-300" onClick={() => removeMany(new Set([active]))}><Trash2 className="h-4 w-4" /></Button>
                  </div>
                </div>
                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-6">
                  {curIssues.length > 0 && (
                    <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-300">⚠ {curIssues.join(' · ')}</div>
                  )}
                  {isAlpaca(cur) ? (
                    <>
                      <Field label="Question or task" hint="What the user asks the AI to do.">
                        <Textarea aria-label="Question or task" value={cur.instruction} onChange={(e) => setField(active, 'instruction', e.target.value)} className="min-h-[110px] text-[15px]" />
                      </Field>
                      <Field label="Extra context (optional)" hint="Text the question refers to, e.g. an article to summarise. Often empty.">
                        <Textarea aria-label="Extra context" value={cur.input} onChange={(e) => setField(active, 'input', e.target.value)} className="min-h-[70px] text-[15px]" />
                      </Field>
                      <Field label="The answer you want" hint="This is what the model learns to say.">
                        <Textarea aria-label="The answer you want" value={cur.output} onChange={(e) => setField(active, 'output', e.target.value)} className="min-h-[220px] text-[15px] leading-relaxed" />
                      </Field>
                    </>
                  ) : (
                    <div className="space-y-3">
                      {(cur as ShareGPTSample).conversations.map((t, k) => (
                        <div key={k} className="space-y-1.5">
                          <div className="flex items-center gap-2">
                            <button onClick={() => setTurn(active, k, { from: t.from === 'human' ? 'gpt' : 'human' })} aria-label={`Switch speaker of turn ${k + 1}`}
                              className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${t.from === 'human' ? 'border-primary/40 text-primary' : 'border-emerald-500/40 text-emerald-300'}`}>
                              {t.from === 'human' ? 'Person' : 'AI'}
                            </button>
                            {(cur as ShareGPTSample).conversations.length > 2 && (
                              <button aria-label={`Remove turn ${k + 1}`} onClick={() => removeTurn(active, k)} className="text-muted-foreground hover:text-red-400"><X className="h-3.5 w-3.5" /></button>
                            )}
                          </div>
                          <Textarea aria-label={`Turn ${k + 1}`} value={t.value} onChange={(e) => setTurn(active, k, { value: e.target.value })} className="min-h-[80px] text-[15px]" />
                        </div>
                      ))}
                      <Button size="sm" variant="outline" onClick={() => addTurn(active)}><Plus className="mr-1 h-3.5 w-3.5" /> Add a turn</Button>
                    </div>
                  )}
                  <p className="text-[11px] text-muted-foreground">Edits save automatically on this device. Use ↑ ↓ in the list to move, Delete to remove.</p>
                </div>
              </>
            ) : (
              <div className="m-auto p-8 text-center text-muted-foreground">
                <p className="mb-3">No examples yet.</p>
                <Button onClick={addBlank}><Plus className="mr-1 h-4 w-4" /> Add one</Button>
              </div>
            )}
          </main>
        </div>

        {/* Footer */}
        {saveError && (
          <div role="alert" className="flex items-start gap-3 border-t border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-200 sm:px-6">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" /><span>{saveError}</span>
          </div>
        )}
        <footer className="flex flex-wrap items-center gap-2 border-t border-white/[0.08] bg-card/60 px-4 py-3 sm:px-6">
          <div className="relative">
            <Button variant="outline" size="sm" onClick={() => setMoreOpen((o) => !o)} disabled={saving}><Sparkles className="mr-1.5 h-3.5 w-3.5" /> Add more with AI</Button>
            {moreOpen && (
              <div className="absolute bottom-full left-0 z-10 mb-2 w-52 rounded-xl border border-white/10 bg-card p-2 shadow-xl">
                {[10, 25, 50].map((n) => (
                  <button key={n} className="w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-white/5" onClick={() => generate(n)}>+ {n} more examples</button>
                ))}
              </div>
            )}
          </div>
          <Button variant="ghost" size="sm" onClick={() => exportData('json')}><Download className="mr-1.5 h-3.5 w-3.5" /> Download</Button>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {trainBlocker && <span className="hidden text-[11px] text-muted-foreground sm:inline">{trainBlocker}</span>}
            <Button variant="outline" onClick={() => save(false)} disabled={saving || samples.length === 0}>
              {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />} Save
            </Button>
            <Button className="nexus-gradient border-0 text-white" onClick={() => save(true)} disabled={saving || samples.length === 0}>
              {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Rocket className="mr-2 h-4 w-4" />} Save &amp; start training
            </Button>
          </div>
        </footer>
        {!saving && samples.length > 0 && !saveError && stats.flagged === 0 && <span className="sr-only"><CheckCircle2 /> Ready to save</span>}
      </div>
    </Overlay>
  );
}

function Field({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 flex items-baseline gap-2">
        <span className="text-sm font-semibold">{label}</span>
        <span className="text-[11px] text-muted-foreground">{hint}</span>
      </div>
      {children}
    </div>
  );
}
