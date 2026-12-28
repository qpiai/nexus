'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { NexusSelect } from '@/components/ui/nexus-select';
import {
  Sparkles, Play, Loader2, CheckCircle2, AlertCircle,
  ArrowRight, RotateCcw, Upload, Database, Cpu, Settings2,
  Layers, Brain, ChevronDown, ChevronUp, Rocket, Zap, Square, Wand2, Check, Eye, TriangleAlert, Compass,
} from 'lucide-react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { SUPPORTED_MODELS, FINETUNE_TYPES, POPULAR_DATASETS, FINETUNE_DEFAULTS, TRAINING_MODES, GRPO_REWARD_TYPES, VLM_DATASETS, VLM_FINETUNE_DEFAULTS } from '@/lib/constants';
import type { HFDatasetMeta } from '@/lib/types';
import { useNotifications } from '@/components/notifications';
import { confettiMedium } from '@/lib/confetti';
import { ProgressRing } from '@/components/ui/progress-ring';
import { AnimatedCheck } from '@/components/ui/animated-check';
import { SyntheticDataEditor, type StudioSaveOptions } from '@/components/pipeline/synthetic-data-editor';
import { InfoTip } from '@/components/ui/info-tip';
import { Tour, useFirstVisit, type TourStep } from '@/components/ui/tour';
import { createSSEParser } from '@/lib/dataset-studio';
import type { SyntheticSample, SyntheticFormat } from '@/lib/types';

interface LogEntry {
  type: string;
  message: string;
  progress?: number;
}

interface LossPoint {
  step: number;
  loss: number;
}

const FT_TOUR: TourStep[] = [
  { target: '[data-tour="ft-steps"]', title: 'Three simple steps', body: 'Teaching a model takes three steps. Each box turns green when it is done, and you can click one to jump to it.' },
  { target: '[data-tour="ft-model"]', title: '1 · Pick a model', body: 'Choose the AI you want to improve. Not sure? A smaller model trains faster and is a great place to start.' },
  { target: '[data-tour="ft-data"]', title: '2 · Add your data', body: 'These are examples of the answers you want. Press “Write with AI”, describe a topic, and we create them for you — or upload your own file.' },
  { target: '[data-tour="ft-recipe"]', title: '3 · The recipe', body: 'We already chose a safe, well-tested recipe. You can open this to change it, but most people never need to.' },
  { target: '[data-tour="ft-start"]', title: 'Press Start', body: 'This bar always tells you what is missing. When everything is ready, press Start training — it keeps running even if you leave the page.' },
];

interface FinetunePanelProps {
  onSwitchTab?: (tab: string) => void;
}

export function FinetunePanel({ onSwitchTab }: FinetunePanelProps) {
  const router = useRouter();
  const { addNotification } = useNotifications();

  // Model & dataset
  const [selectedModel, setSelectedModel] = useState('');
  const [finetuneType, setFinetuneType] = useState<string>(FINETUNE_DEFAULTS.finetuningType);
  const [selectedDataset, setSelectedDataset] = useState('');
  const [uploadedDatasets, setUploadedDatasets] = useState<{ id: string; name: string; format: string; samples: number }[]>([]);

  // Training mode (SFT / GRPO)
  const [trainingMode, setTrainingMode] = useState<string>(FINETUNE_DEFAULTS.trainingMode);
  const [rewardType, setRewardType] = useState<string>(FINETUNE_DEFAULTS.rewardType);
  const [numGenerations, setNumGenerations] = useState(FINETUNE_DEFAULTS.numGenerations);
  const [grpoBeta, setGrpoBeta] = useState(FINETUNE_DEFAULTS.grpoBeta);

  // Advanced config
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [epochs, setEpochs] = useState(FINETUNE_DEFAULTS.epochs);
  const [batchSize, setBatchSize] = useState(FINETUNE_DEFAULTS.batchSize);
  const [learningRate, setLearningRate] = useState(FINETUNE_DEFAULTS.learningRate);
  const [loraRank, setLoraRank] = useState(FINETUNE_DEFAULTS.loraRank);
  const [loraAlpha, setLoraAlpha] = useState(FINETUNE_DEFAULTS.loraAlpha);
  const [maxSeqLength, setMaxSeqLength] = useState(FINETUNE_DEFAULTS.maxSeqLength);
  const [mergeAdapters, setMergeAdapters] = useState(FINETUNE_DEFAULTS.mergeAdapters);

  // Progress state
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [progress, setProgress] = useState(0);
  const [lossData, setLossData] = useState<LossPoint[]>([]);
  const [outputDir, setOutputDir] = useState<string | null>(null);
  const [finalResult, setFinalResult] = useState<Record<string, unknown> | null>(null);

  // VLM state
  const [isVLM, setIsVLM] = useState(false);
  const [maxSamples, setMaxSamples] = useState(0);
  const [hfDatasetId, setHfDatasetId] = useState('');
  const [hfMeta, setHfMeta] = useState<HFDatasetMeta | null>(null);
  const [hfLoading, setHfLoading] = useState(false);
  const [hfError, setHfError] = useState('');

  // File upload
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Synthetic data editor
  const [showSyntheticEditor, setShowSyntheticEditor] = useState(false);
  const [studioInitial, setStudioInitial] = useState<{ samples: SyntheticSample[]; format: SyntheticFormat; name?: string } | undefined>(undefined);
  const [showRecipe, setShowRecipe] = useState(false);
  const [engine, setEngine] = useState<{ ready: boolean; gpu: boolean; gpuName?: string; engine: string | null; message: string } | null>(null);
  const [flashStep, setFlashStep] = useState<string | null>(null);
  const [tourRun, setTourRun] = useFirstVisit('finetune');

  useEffect(() => {
    const storedRec = sessionStorage.getItem('nexus-recommendation');
    if (storedRec) {
      const lower = storedRec.toLowerCase();
      const match = SUPPORTED_MODELS.find(m => lower.includes(m.name.toLowerCase()));
      if (match) {
        setSelectedModel(match.repoId);
      }
    }
  }, []);

  useEffect(() => {
    fetch('/api/finetune/engine').then(r => (r.ok ? r.json() : null)).then(d => { if (d) setEngine(d); }).catch(() => {});
  }, []);

  useEffect(() => {
    fetch('/api/finetune/datasets')
      .then(res => res.json())
      .then(data => {
        if (data.datasets?.length > 0) {
          setUploadedDatasets(data.datasets);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    let pollInterval: ReturnType<typeof setInterval> | null = null;

    async function fetchStatus() {
      try {
        const res = await fetch('/api/finetune/status');
        if (!res.ok) return;
        const data = await res.json();

        if (data.running || data.done || data.logs?.length > 0) {
          setLogs(data.logs || []);
          setLossData(data.lossData || []);
          setProgress(data.progress || 0);
          setError(data.error || null);
          setDone(data.done || false);
          setRunning(data.running || false);
          setOutputDir(data.outputDir || null);
          setFinalResult(data.finalResult || null);
          if (data.model) setSelectedModel(data.model);
          if (data.finetuningType) setFinetuneType(data.finetuningType);
        }
      } catch {
        // ignore
      }
    }

    fetchStatus().then(() => {
      pollInterval = setInterval(async () => {
        try {
          const res = await fetch('/api/finetune/status');
          if (!res.ok) return;
          const data = await res.json();
          setLogs(data.logs || []);
          setLossData(data.lossData || []);
          setProgress(data.progress || 0);
          setError(data.error || null);
          setDone(data.done || false);
          setRunning(data.running || false);
          setOutputDir(data.outputDir || null);
          setFinalResult(data.finalResult || null);

          if (!data.running && pollInterval) {
            clearInterval(pollInterval);
            pollInterval = null;
          }
        } catch {
          // ignore
        }
      }, 2000);
    });

    return () => {
      if (pollInterval) clearInterval(pollInterval);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleUploadDataset = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('file', file);

      const res = await fetch('/api/finetune/upload-dataset', {
        method: 'POST',
        body: formData,
      });

      if (!res.ok) {
        const err = await res.json();
        setError(err.error || 'Upload failed');
        return;
      }

      const result = await res.json();
      const newDataset = {
        id: result.path,
        name: result.name,
        format: result.format,
        samples: result.samples,
      };
      setUploadedDatasets(prev => [...prev, newDataset]);
      setSelectedDataset(result.path);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }, []);

  const handleModelChange = useCallback((repoId: string) => {
    setSelectedModel(repoId);
    setDone(false);
    setError(null);
    const model = SUPPORTED_MODELS.find(m => m.repoId === repoId);
    const vlm = model?.modelType === 'VLM';
    const kindChanged = vlm !== isVLM;
    setIsVLM(vlm);
    if (vlm) {
      setBatchSize(VLM_FINETUNE_DEFAULTS.batchSize);
      setLearningRate(VLM_FINETUNE_DEFAULTS.learningRate);
      setMaxSeqLength(VLM_FINETUNE_DEFAULTS.maxSeqLength);
      setMaxSamples(VLM_FINETUNE_DEFAULTS.maxSamples);
      setLoraAlpha(VLM_FINETUNE_DEFAULTS.loraAlpha);
    } else {
      setBatchSize(FINETUNE_DEFAULTS.batchSize);
      setLearningRate(FINETUNE_DEFAULTS.learningRate);
      setMaxSeqLength(FINETUNE_DEFAULTS.maxSeqLength);
      setLoraAlpha(FINETUNE_DEFAULTS.loraAlpha);
      setMaxSamples(0);
    }
    // Only forget the chosen dataset when switching between text and vision models (their datasets differ).
    // Before, picking any model wiped a dataset that had just been saved, so "Start" stayed disabled.
    if (kindChanged) setSelectedDataset('');
  }, [isVLM]);

  const fetchHFMetadata = useCallback(async () => {
    if (!hfDatasetId || !hfDatasetId.includes('/')) return;
    setHfLoading(true);
    setHfError('');
    try {
      const res = await fetch(`/api/finetune/hf-dataset?id=${encodeURIComponent(hfDatasetId)}`);
      const data = await res.json();
      if (data.error) { setHfError(data.error); setHfMeta(null); }
      else { setHfMeta(data); }
    } catch { setHfError('Failed to fetch dataset info'); }
    finally { setHfLoading(false); }
  }, [hfDatasetId]);

  const startFinetuning = useCallback((datasetOverride?: unknown) => {
    const chosenDataset = typeof datasetOverride === 'string' ? datasetOverride : selectedDataset;
    if (!selectedModel || !chosenDataset) return;

    setRunning(true);
    setDone(false);
    setError(null);
    setLogs([]);
    setProgress(0);
    setLossData([]);
    setOutputDir(null);
    setFinalResult(null);

    const modelName = SUPPORTED_MODELS.find(m => m.repoId === selectedModel)?.name || selectedModel;
    const modeLabel = trainingMode === 'grpo' ? 'GRPO' : 'SFT';
    addNotification('info', 'Finetuning Started', `${modeLabel} training ${modelName} with ${finetuneType.toUpperCase()}`);

    const effectiveDataset = (chosenDataset === 'huggingface' && hfDatasetId) ? 'huggingface' : chosenDataset;

    fetch('/api/finetune/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: selectedModel,
        dataset: effectiveDataset,
        config: {
          epochs,
          batchSize,
          learningRate,
          loraRank,
          loraAlpha,
          maxSeqLength,
          finetuningType: finetuneType,
          mergeAdapters,
          trainingMode,
          rewardType,
          numGenerations,
          grpoBeta,
          isVLM,
          maxSamples: isVLM ? maxSamples : 0,
          hfDatasetId: chosenDataset === 'huggingface' ? hfDatasetId : '',
        },
      }),
    }).then(async (res) => {
      if (!res.ok) {
        try {
          const errBody = await res.json();
          setError(errBody.error || `Server error (${res.status})`);
        } catch {
          setError(`Server error (${res.status})`);
        }
        setRunning(false);
        return;
      }

      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      // One parser keeps each event's lines together even when a network chunk ends in the middle of one.
      const parser = createSSEParser((eventType, raw) => {
        const data = raw as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
        if (eventType === 'progress') {
          setLogs(prev => [...prev, { type: 'progress', message: data.message, progress: data.progress }]);
          if (data.progress) setProgress(data.progress);
        } else if (eventType === 'loss') {
          setLogs(prev => [...prev, { type: 'loss', message: data.message, progress: data.progress }]);
          if (data.progress) setProgress(data.progress);
          if (data.loss !== undefined && data.step !== undefined) {
            setLossData(prev => [...prev, { step: data.step, loss: data.loss }]);
          }
        } else if (eventType === 'complete') {
          setLogs(prev => [...prev, { type: 'complete', message: data.message, progress: 1.0 }]);
          setProgress(1.0);
          setDone(true);
          if (data.output_dir) setOutputDir(data.output_dir);
          setFinalResult(data);
          addNotification('success', 'Finetuning Complete', data.message || 'Model training finished successfully');
          confettiMedium();
        } else if (eventType === 'error') {
          setLogs(prev => [...prev, { type: 'error', message: data.message }]);
          setError(data.message);
          addNotification('error', 'Finetuning Error', data.message);
        } else if (eventType === 'warning') {
          setLogs(prev => [...prev, { type: 'warning', message: data.message }]);
        } else if (eventType === 'log') {
          setLogs(prev => [...prev, { type: 'log', message: data.message }]);
        } else if (eventType === 'info') {
          setLogs(prev => [...prev, { type: 'info', message: data.message || `Starting finetuning: ${data.model}` }]);
        } else if (eventType === 'done') {
          setRunning(false);
        }
      });

      while (reader) {
        const { done: streamDone, value } = await reader.read();
        if (streamDone) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.end();
      setRunning(false);
    }).catch((err) => {
      setError(err.message);
      setRunning(false);
      addNotification('error', 'Finetuning Failed', err.message);
    });
  }, [selectedModel, selectedDataset, epochs, batchSize, learningRate, loraRank, loraAlpha, maxSeqLength, finetuneType, mergeAdapters, trainingMode, rewardType, numGenerations, grpoBeta, isVLM, maxSamples, hfDatasetId, addNotification]);

  const stopFinetuning = useCallback(async () => {
    try {
      const res = await fetch('/api/finetune/stop', { method: 'POST' });
      if (res.ok) {
        setRunning(false);
        setError('Training stopped by user');
        setLogs(prev => [...prev, { type: 'error', message: 'Training stopped by user' }]);
        addNotification('warning', 'Training Stopped', 'Finetuning job was stopped by user');
      }
    } catch {
      // ignore
    }
  }, [addNotification]);

  const scrollToStep = (id: string) => {
    document.getElementById(`ft-step-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setFlashStep(id);
    setTimeout(() => setFlashStep(null), 1800);
  };

  /** "Save" and "Save & start training" in the Dataset Studio. */
  const handleStudioSave = (datasetPath: string, name: string, format: string, samples: number, opts: StudioSaveOptions) => {
    setUploadedDatasets(prev => [...prev.filter(d => d.id !== datasetPath), { id: datasetPath, name, format, samples }]);
    setSelectedDataset(datasetPath);
    setShowSyntheticEditor(false);
    setStudioInitial(undefined);
    if (!opts.train) return;
    if (selectedModel) {
      startFinetuning(datasetPath);
    } else {
      addNotification('info', 'Dataset saved', 'One more step: pick the model to train, then press Start training.');
      setTimeout(() => scrollToStep('model'), 150);
    }
  };

  const openStudio = async (datasetId?: string) => {
    setStudioInitial(undefined);
    if (datasetId) {
      try {
        const res = await fetch(`/api/finetune/dataset-content?path=${encodeURIComponent(datasetId)}`);
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || 'Could not open this dataset');
        setStudioInitial({ samples: body.samples, format: body.format, name: body.name });
      } catch (e) {
        addNotification('error', 'Could not open dataset', (e as Error).message);
        return;
      }
    }
    setShowSyntheticEditor(true);
  };

  const goToQuantize = () => {
    if (onSwitchTab) {
      onSwitchTab('quantize');
    } else {
      router.push('/quantize');
    }
  };

  const selectedModelInfo = SUPPORTED_MODELS.find(m => m.repoId === selectedModel);
  const ftTypeInfo = FINETUNE_TYPES.find(t => t.id === finetuneType);
  const modeInfo = TRAINING_MODES.find(m => m.id === trainingMode);

  const datasetSource = isVLM ? VLM_DATASETS : POPULAR_DATASETS;
  const allDatasetOptions = [
    ...datasetSource.filter(d => d.id !== 'custom').map(d => ({
      value: d.id,
      label: d.name,
      description: d.samples > 0 ? `${d.description} (${d.samples.toLocaleString()} samples)` : d.description,
    })),
    ...uploadedDatasets.map(d => ({
      value: d.id,
      label: `${d.name} (uploaded)`,
      description: `${d.format} format, ${d.samples.toLocaleString()} samples`,
    })),
  ];

  const modelOptions = SUPPORTED_MODELS
    .filter(m => m.modelType === 'LLM' || m.modelType === 'VLM')
    .map(m => ({
      value: m.repoId,
      label: m.name,
      description: m.description || `${m.paramB}B params`,
      tags: [m.family, m.modelType],
    }));

  const isLocalDataset = !!selectedDataset && (selectedDataset.startsWith('/') || selectedDataset.includes('/output/'));
  const datasetLabel = selectedDataset
    ? (uploadedDatasets.find(d => d.id === selectedDataset)?.name
      || POPULAR_DATASETS.find(d => d.id === selectedDataset)?.name
      || selectedDataset.split('/').pop()?.replace(/\.jsonl?$/, '')
      || 'Custom')
    : null;
  const datasetCount = uploadedDatasets.find(d => d.id === selectedDataset)?.samples;
  const nextStep: { id: string; text: string } | null = !selectedModel
    ? { id: 'model', text: 'Pick a model to teach' }
    : !selectedDataset
      ? { id: 'data', text: 'Add your training data' }
      : (selectedDataset === 'huggingface' && !(hfDatasetId && hfDatasetId.includes('/')))
        ? { id: 'data', text: 'Enter the dataset name (owner/name)' }
        : null;
  const flash = (id: string) => (flashStep === id ? 'ring-2 ring-primary/70 shadow-lg shadow-primary/20' : '');

  const canStart = selectedModel && selectedDataset && !running &&
    (selectedDataset !== 'huggingface' || (hfDatasetId && hfDatasetId.includes('/')));

  return (
    <div className="px-4 py-6 md:px-6 md:py-8 lg:px-8 space-y-6 md:space-y-8 page-container">
      <Tour id="finetune" steps={FT_TOUR} run={tourRun} onClose={() => setTourRun(false)} />
      <div className="flex justify-end">
        <button onClick={() => setTourRun(true)} className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-1.5 text-xs hover:bg-white/5"><Compass className="h-3.5 w-3.5 text-primary" />Take the tour</button>
      </div>

      {/* Engine notice */}
      {engine && !engine.ready && (
        <div role="alert" className="flex items-start gap-3 rounded-2xl border border-red-500/30 bg-red-500/10 p-4">
          <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0 text-red-400" />
          <div>
            <p className="text-sm font-semibold text-red-300">Training can&apos;t run on this server yet</p>
            <p className="text-xs text-muted-foreground">{engine.message}</p>
          </div>
        </div>
      )}
      {engine && engine.ready && !engine.gpu && (
        <div className="flex items-start gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4">
          <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
          <p className="text-xs text-amber-100/90">{engine.message}</p>
        </div>
      )}

      {/* Your journey */}
      <nav data-tour="ft-steps" aria-label="Finetuning steps" className="grid grid-cols-1 gap-2 sm:grid-cols-3 sm:gap-3">
        {[
          { id: 'model', n: 1, title: 'Pick a model', sub: selectedModelInfo?.name || 'Choose what to teach', ok: !!selectedModel, Icon: Brain },
          { id: 'data', n: 2, title: 'Add your data', sub: datasetLabel ? `${datasetLabel}${datasetCount ? ` · ${datasetCount} examples` : ''}` : 'Create or upload examples', ok: !!selectedDataset, Icon: Database },
          { id: 'train', n: 3, title: 'Train', sub: done ? 'Finished' : running ? `Training… ${Math.round(progress * 100)}%` : error ? 'Needs attention' : 'Press Start training', ok: done, Icon: Rocket },
        ].map(st => {
          const active = running && st.id === 'train';
          return (
            <button key={st.id} onClick={() => scrollToStep(st.id === 'train' ? 'start' : st.id)} aria-label={`Step ${st.n}: ${st.title}`}
              className={`group flex items-center gap-3 rounded-2xl border p-3.5 text-left transition-all ${st.ok ? 'border-emerald-500/30 bg-emerald-500/[0.06]' : active ? 'border-primary/40 bg-primary/[0.07]' : 'border-white/[0.08] hover:border-white/20 hover:bg-white/[0.03]'}`}>
              <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-sm font-bold ${st.ok ? 'bg-emerald-500/20 text-emerald-300' : active ? 'bg-primary/20 text-primary' : 'bg-white/[0.06] text-muted-foreground'}`}>
                {st.ok ? <Check className="h-5 w-5" /> : active ? <Loader2 className="h-4 w-4 animate-spin" /> : st.n}
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-semibold">{st.title}</span>
                <span className="block truncate text-xs text-muted-foreground">{st.sub}</span>
              </span>
            </button>
          );
        })}
      </nav>

      {/* Configuration + Progress Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-4 md:gap-5">
        {/* Left: Configuration */}
        <div className="lg:col-span-2 space-y-4 md:space-y-5">
          {/* Model Selection */}
          <Card data-tour="ft-model" id="ft-step-model" className={`animate-fade-in-up relative overflow-hidden transition-shadow ${flash('model')}`}>
            <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-violet-500 via-violet-500/60 to-transparent" />
            <CardHeader className="border-b border-white/[0.06]">
              <CardTitle className="text-sm flex items-center gap-2">
                <div className="h-7 w-7 rounded-lg bg-violet-500/10 flex items-center justify-center">
                  <Cpu className="h-3.5 w-3.5 text-violet-400" />
                </div>
                1 · Pick a model
                <InfoTip text="This is the AI you will teach. Smaller models train faster; bigger ones can learn more. If you're unsure, start small." />
              </CardTitle>
            </CardHeader>
            <CardContent className="p-6 md:p-7 pt-6 space-y-4">
              <div>
                <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">Base Model</label>
                <NexusSelect
                  value={selectedModel}
                  onChange={handleModelChange}
                  icon={<Brain className="h-4 w-4" />}
                  placeholder="Select a model"
                  maxHeight={300}
                  searchable
                  options={modelOptions}
                  disabled={running}
                />
                {selectedModelInfo && (
                  <div className="flex gap-2 mt-3">
                    <Badge variant="default">{selectedModelInfo.paramB}B params</Badge>
                    <Badge variant="outline">{selectedModelInfo.methods.join(', ')}</Badge>
                    {isVLM && <Badge variant="secondary" className="bg-violet-500/15 text-violet-400 border-violet-500/30">VLM</Badge>}
                  </div>
                )}
                {isVLM && (
                  <p className="text-xs text-violet-400 mt-2 flex items-center gap-1.5">
                    <span className="h-1.5 w-1.5 rounded-full bg-violet-400" />
                    Vision-Language Model — image+text fine-tuning with QLoRA
                  </p>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Dataset Selection */}
          <Card data-tour="ft-data" id="ft-step-data" className={`animate-fade-in-up stagger-3 relative overflow-hidden transition-shadow ${flash('data')}`}>
            <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-primary via-primary/60 to-transparent" />
            <CardHeader className="border-b border-white/[0.06]">
              <CardTitle className="text-sm flex items-center gap-2">
                <div className="h-7 w-7 rounded-lg bg-primary/10 flex items-center justify-center">
                  <Database className="h-3.5 w-3.5 text-primary" />
                </div>
                2 · Add your data
                <InfoTip text="These are the examples your model learns from: questions with the answers you want. Let the AI write them for you, upload your own file, or use a ready-made set." />
              </CardTitle>
            </CardHeader>
            <CardContent className="p-6 md:p-7 pt-6 space-y-4">
              <div>
                <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">Training Dataset</label>
                <NexusSelect
                  value={selectedDataset}
                  onChange={v => setSelectedDataset(v)}
                  icon={<Database className="h-4 w-4" />}
                  placeholder="Select a dataset"
                  maxHeight={280}
                  options={allDatasetOptions}
                  disabled={running}
                />
              </div>
              {/* HuggingFace Dataset ID input — shown when 'huggingface' selected */}
              {selectedDataset === 'huggingface' && (
                <div className="space-y-2.5">
                  <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">HuggingFace Dataset ID</label>
                  <Input
                    placeholder="e.g. HuggingFaceH4/ultrachat_200k"
                    value={hfDatasetId}
                    onChange={(e) => setHfDatasetId(e.target.value)}
                    onBlur={() => fetchHFMetadata()}
                    disabled={running}
                    className="h-10"
                  />
                  {hfLoading && <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Loader2 className="h-3 w-3 animate-spin" /> Fetching dataset info...</p>}
                  {hfError && <p className="text-xs text-red-400">{hfError}</p>}
                  {hfMeta && (
                    <div className="text-xs text-muted-foreground p-3 rounded-xl bg-accent/30 border border-white/[0.06] space-y-1">
                      <p className="font-semibold text-foreground">{hfMeta.id}</p>
                      {hfMeta.description && <p className="line-clamp-2">{hfMeta.description.slice(0, 150)}</p>}
                      <div className="flex items-center gap-2 flex-wrap">
                        <span>{hfMeta.downloads.toLocaleString()} downloads</span>
                        {hfMeta.hasImages && <Badge variant="outline" className="text-[9px] px-1.5 py-0 text-violet-400 border-violet-500/30">Has Images</Badge>}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Max Samples — shown for VLM models */}
              {isVLM && selectedDataset && selectedDataset !== 'custom' && (
                <div>
                  <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">
                    Max Samples
                    <span className="text-muted-foreground/50 normal-case tracking-normal ml-1 font-normal">0 = use all</span>
                  </label>
                  <Input
                    type="number"
                    value={maxSamples}
                    onChange={(e) => setMaxSamples(Number(e.target.value))}
                    min={0}
                    disabled={running}
                    className="h-10"
                  />
                </div>
              )}

              {isLocalDataset && (
                <div className="flex items-center gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] p-3">
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-400" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold">{datasetLabel}</p>
                    <p className="text-xs text-muted-foreground">{datasetCount ? `${datasetCount} examples · ` : ''}ready to train on</p>
                  </div>
                  <Button size="sm" variant="outline" onClick={() => openStudio(selectedDataset)} disabled={running}>
                    <Eye className="mr-1.5 h-3.5 w-3.5" /> View &amp; edit
                  </Button>
                </div>
              )}

              <div>
                <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Or make your own</p>
                <input ref={fileInputRef} type="file" accept=".json,.jsonl" onChange={handleUploadDataset} className="hidden" disabled={running} />
                <div className="grid grid-cols-2 gap-2.5">
                  <button onClick={() => openStudio()} disabled={running}
                    className="flex flex-col items-start gap-1 rounded-xl border border-violet-500/25 bg-violet-500/[0.06] p-3.5 text-left transition-all hover:border-violet-400/50 hover:bg-violet-500/10 disabled:opacity-50">
                    <Wand2 className="h-5 w-5 text-violet-300" />
                    <span className="text-sm font-semibold">Write with AI</span>
                    <span className="text-[11px] leading-snug text-muted-foreground">Describe a topic — we create the examples</span>
                  </button>
                  <button onClick={() => fileInputRef.current?.click()} disabled={running || uploading}
                    className="flex flex-col items-start gap-1 rounded-xl border border-white/[0.09] p-3.5 text-left transition-all hover:border-white/25 hover:bg-white/[0.03] disabled:opacity-50">
                    {uploading ? <Loader2 className="h-5 w-5 animate-spin" /> : <Upload className="h-5 w-5 text-muted-foreground" />}
                    <span className="text-sm font-semibold">{uploading ? 'Uploading…' : 'Upload a file'}</span>
                    <span className="text-[11px] leading-snug text-muted-foreground">.json or .jsonl you already have</span>
                  </button>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Dataset Studio (full-screen) */}
          {showSyntheticEditor && (
            <SyntheticDataEditor
              key={studioInitial?.name ?? 'new'}
              initial={studioInitial}
              trainBlocker={!selectedModel ? 'You\u2019ll pick a model next' : undefined}
              onSave={handleStudioSave}
              onClose={() => { setShowSyntheticEditor(false); setStudioInitial(undefined); }}
            />
          )}

          {/* How should it learn? (collapsed by default: sensible defaults are already chosen) */}
          <Card data-tour="ft-recipe" className="animate-fade-in-up stagger-4 relative overflow-hidden">
            <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-cyan-500 via-cyan-500/60 to-transparent" />
            <button onClick={() => setShowRecipe(v => !v)} aria-expanded={showRecipe} className="flex w-full items-center gap-3 p-5 text-left">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-cyan-500/10"><Zap className="h-4 w-4 text-cyan-400" /></div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold">3 · How should it learn?</p>
                <p className="truncate text-xs text-muted-foreground">We picked a safe recipe: {modeInfo?.name || 'SFT'} + {ftTypeInfo?.name || 'QLoRA'}, {epochs} rounds. Change only if you know why.</p>
              </div>
              {showRecipe ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
            </button>
          </Card>
          {showRecipe && (<div className="space-y-4 md:space-y-5">
          {/* Training Mode (SFT / GRPO) — hidden for VLM (VLM always uses SFT) */}
          {!isVLM && <Card className="animate-fade-in-up stagger-2 relative overflow-hidden">
            <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-cyan-500 via-cyan-500/60 to-transparent" />
            <CardHeader className="border-b border-white/[0.06]">
              <CardTitle className="text-sm flex items-center gap-2">
                <div className="h-7 w-7 rounded-lg bg-cyan-500/10 flex items-center justify-center">
                  <Zap className="h-3.5 w-3.5 text-cyan-400" />
                </div>
                Training Mode
                <Badge variant="outline" className="ml-auto text-[9px] px-1.5 py-0">Unsloth</Badge>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-6 md:p-7 pt-6 space-y-3">
              {TRAINING_MODES.map(mode => {
                const isSelected = trainingMode === mode.id;
                return (
                  <button
                    key={mode.id}
                    onClick={() => setTrainingMode(mode.id)}
                    disabled={running}
                    className={`w-full flex items-center gap-4 p-4 rounded-xl border transition-all duration-200 text-left ${
                      isSelected
                        ? 'border-cyan-500/30 bg-cyan-500/5 shadow-sm'
                        : 'border-white/[0.06] hover:bg-accent/50 hover:border-white/[0.1]'
                    } disabled:opacity-50`}
                  >
                    <div className={`h-10 w-10 rounded-xl flex items-center justify-center shrink-0 ${isSelected ? 'bg-gradient-to-br from-cyan-500/20 to-cyan-500/5 shadow-sm' : 'bg-accent/60'}`}>
                      <Zap className={`h-4 w-4 ${isSelected ? 'text-cyan-400' : 'text-muted-foreground'}`} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <p className={`text-sm font-semibold ${isSelected ? 'text-foreground' : 'text-muted-foreground'}`}>{mode.name}</p>
                        {mode.badge && <Badge variant={mode.badge === 'Recommended' ? 'success' : 'outline'} className="text-[9px] px-1.5 py-0">{mode.badge}</Badge>}
                      </div>
                      <p className="text-[10px] text-muted-foreground/70 mt-0.5">{mode.description}</p>
                    </div>
                  </button>
                );
              })}

              {/* GRPO Options -- shown when GRPO is selected */}
              {trainingMode === 'grpo' && (
                <div className="mt-4 space-y-3 p-4 rounded-xl border border-cyan-500/20 bg-cyan-500/5">
                  <p className="text-[10px] font-semibold text-cyan-400 uppercase tracking-wider">GRPO Settings</p>
                  <div>
                    <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">Reward Type</label>
                    <NexusSelect
                      value={rewardType}
                      onChange={v => setRewardType(v)}
                      options={GRPO_REWARD_TYPES.map(r => ({
                        value: r.id,
                        label: r.name,
                        description: r.description,
                      }))}
                      disabled={running}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">Generations</label>
                      <NexusSelect
                        value={String(numGenerations)}
                        onChange={v => setNumGenerations(Number(v))}
                        options={[2, 4, 6, 8].map(n => ({ value: String(n), label: String(n) }))}
                        disabled={running}
                      />
                    </div>
                    <div>
                      <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">Beta</label>
                      <NexusSelect
                        value={String(grpoBeta)}
                        onChange={v => setGrpoBeta(Number(v))}
                        options={[
                          { value: '0.01', label: '0.01' },
                          { value: '0.05', label: '0.05' },
                          { value: '0.1', label: '0.1 (Default)' },
                          { value: '0.2', label: '0.2' },
                        ]}
                        disabled={running}
                      />
                    </div>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>}

          {/* Finetune Type */}
          <Card className="animate-fade-in-up stagger-2 relative overflow-hidden">
            <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-emerald-500 via-emerald-500/60 to-transparent" />
            <CardHeader className="border-b border-white/[0.06]">
              <CardTitle className="text-sm flex items-center gap-2">
                <div className="h-7 w-7 rounded-lg bg-emerald-500/10 flex items-center justify-center">
                  <Sparkles className="h-3.5 w-3.5 text-emerald-400" />
                </div>
                Finetuning Method
              </CardTitle>
            </CardHeader>
            <CardContent className="p-6 md:p-7 pt-6 space-y-3">
              {FINETUNE_TYPES.map(ft => {
                const isSelected = finetuneType === ft.id;
                return (
                  <button
                    key={ft.id}
                    onClick={() => { setFinetuneType(ft.id as typeof finetuneType); }}
                    disabled={running}
                    className={`w-full flex items-center gap-4 p-4 rounded-xl border transition-all duration-200 text-left ${
                      isSelected
                        ? 'border-primary/30 bg-primary/5 shadow-sm'
                        : 'border-white/[0.06] hover:bg-accent/50 hover:border-white/[0.1]'
                    } disabled:opacity-50`}
                  >
                    <div className={`h-10 w-10 rounded-xl flex items-center justify-center shrink-0 ${isSelected ? 'bg-gradient-to-br from-emerald-500/20 to-emerald-500/5 shadow-sm' : 'bg-accent/60'}`}>
                      <Sparkles className={`h-4 w-4 ${isSelected ? 'text-emerald-400' : 'text-muted-foreground'}`} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <p className={`text-sm font-semibold ${isSelected ? 'text-foreground' : 'text-muted-foreground'}`}>{ft.name}</p>
                        {ft.badge && <Badge variant={ft.badge === 'Recommended' ? 'success' : 'outline'} className="text-[9px] px-1.5 py-0">{ft.badge}</Badge>}
                      </div>
                      <p className="text-[10px] text-muted-foreground/70 mt-0.5">{ft.description}</p>
                    </div>
                  </button>
                );
              })}
            </CardContent>
          </Card>

          </div>)}

          {/* Advanced Config */}
          <Card className="animate-fade-in-up stagger-4 relative overflow-hidden">
            <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-amber-400 via-amber-400/60 to-transparent" />
            <CardHeader className="border-b border-white/[0.06]">
              <button
                onClick={() => setShowAdvanced(!showAdvanced)}
                className="w-full flex items-center justify-between"
              >
                <CardTitle className="text-sm flex items-center gap-2">
                  <div className="h-7 w-7 rounded-lg bg-amber-400/10 flex items-center justify-center">
                    <Settings2 className="h-3.5 w-3.5 text-amber-400" />
                  </div>
                  Advanced Configuration
                </CardTitle>
                {showAdvanced ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
              </button>
            </CardHeader>
            {showAdvanced && (
              <CardContent className="p-6 md:p-7 pt-6 space-y-4">
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">Epochs</label>
                    <Input
                      type="number"
                      value={epochs}
                      onChange={e => setEpochs(Number(e.target.value))}
                      min={1}
                      max={100}
                      disabled={running}
                      className="h-10"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">Batch Size</label>
                    <NexusSelect
                      value={String(batchSize)}
                      onChange={v => setBatchSize(Number(v))}
                      options={[1, 2, 4, 8, 16].map(n => ({ value: String(n), label: String(n) }))}
                      disabled={running}
                    />
                  </div>
                </div>
                <div>
                  <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">Learning Rate</label>
                  <NexusSelect
                    value={String(learningRate)}
                    onChange={v => setLearningRate(Number(v))}
                    options={[
                      { value: '1e-5', label: '1e-5 (Conservative)' },
                      { value: '5e-5', label: '5e-5' },
                      { value: '0.0001', label: '1e-4' },
                      { value: '0.0002', label: '2e-4 (Default)' },
                      { value: '0.0005', label: '5e-4' },
                      { value: '0.001', label: '1e-3 (Aggressive)' },
                    ]}
                    disabled={running}
                  />
                </div>
                {finetuneType !== 'full' && (
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">LoRA Rank</label>
                      <NexusSelect
                        value={String(loraRank)}
                        onChange={v => setLoraRank(Number(v))}
                        options={[4, 8, 16, 32, 64, 128].map(n => ({ value: String(n), label: String(n) }))}
                        disabled={running}
                      />
                    </div>
                    <div>
                      <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">LoRA Alpha</label>
                      <NexusSelect
                        value={String(loraAlpha)}
                        onChange={v => setLoraAlpha(Number(v))}
                        options={[8, 16, 32, 64, 128].map(n => ({ value: String(n), label: String(n) }))}
                        disabled={running}
                      />
                    </div>
                  </div>
                )}
                <div>
                  <label className="text-[10px] font-semibold text-muted-foreground mb-2.5 block uppercase tracking-wider">Max Sequence Length</label>
                  <NexusSelect
                    value={String(maxSeqLength)}
                    onChange={v => setMaxSeqLength(Number(v))}
                    options={[
                      { value: '512', label: '512' },
                      { value: '1024', label: '1024' },
                      { value: '2048', label: '2048 (Default)' },
                      { value: '4096', label: '4096' },
                    ]}
                    disabled={running}
                  />
                </div>
                <div className="flex items-center gap-3 p-3 rounded-xl border border-white/[0.06] bg-accent/30">
                  <input
                    type="checkbox"
                    id="merge-adapters-panel"
                    checked={mergeAdapters}
                    onChange={e => setMergeAdapters(e.target.checked)}
                    disabled={running || finetuneType === 'full'}
                    className="h-4 w-4 rounded border-border accent-primary"
                  />
                  <label htmlFor="merge-adapters-panel" className="text-sm text-muted-foreground cursor-pointer">
                    Merge adapters into base model after training
                  </label>
                </div>
              </CardContent>
            )}
          </Card>

          {/* Start / Stop (stays in view while you scroll) */}
          <div data-tour="ft-start" id="ft-step-start" className={`sticky bottom-3 z-30 rounded-2xl border border-white/10 bg-card/95 p-3 shadow-2xl backdrop-blur ${flash('start')}`}>
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1 text-sm" aria-live="polite">
                {running ? (
                  <span className="font-medium text-primary">Training… {Math.round(progress * 100)}%</span>
                ) : done ? (
                  <span className="font-medium text-emerald-400">Finished — see the result on the right</span>
                ) : nextStep ? (
                  <button className="text-left text-amber-300 hover:underline" onClick={() => scrollToStep(nextStep.id)}>Next: {nextStep.text} →</button>
                ) : (
                  <span className="text-muted-foreground"><span className="font-semibold text-foreground">{selectedModelInfo?.name}</span> will learn from <span className="font-semibold text-foreground">{datasetLabel}</span></span>
                )}
              </div>
              {running ? (
                <Button size="lg" onClick={stopFinetuning} className="h-11 bg-red-600 px-6 text-white hover:bg-red-700 border-0">
                  <Square className="mr-2 h-4 w-4" /> Stop
                </Button>
              ) : !done && (
                <Button size="lg" onClick={() => startFinetuning()} disabled={!canStart || (engine ? !engine.ready : false)} className="nexus-gradient h-11 border-0 px-6 text-white">
                  <Play className="mr-2 h-4 w-4" /> Start training
                </Button>
              )}
            </div>
          </div>
        </div>

        {/* Right: Progress & Output */}
        <div className="lg:col-span-3 space-y-4 md:space-y-5">
          {/* Progress Card */}
          {(running || done || error) ? (
            <Card className={`animate-fade-in-up overflow-hidden ${done ? 'border-emerald-500/20' : error && !done ? 'border-destructive/20' : 'border-primary/20'}`}>
              <div className={`h-px w-full ${done ? 'bg-emerald-500' : error && !done ? 'bg-destructive' : 'nexus-gradient'}`} />
              <CardHeader className="border-b border-white/[0.06]">
                <CardTitle className="text-sm flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    {running && <div className="h-7 w-7 rounded-lg bg-primary/10 flex items-center justify-center"><Loader2 className="h-3.5 w-3.5 animate-spin text-primary" /></div>}
                    {done && <div className="h-7 w-7 rounded-lg bg-emerald-500/10 flex items-center justify-center"><CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" /></div>}
                    {error && !done && <div className="h-7 w-7 rounded-lg bg-destructive/10 flex items-center justify-center"><AlertCircle className="h-3.5 w-3.5 text-destructive" /></div>}
                    <span>Training Progress</span>
                  </div>
                  <span className={`text-lg font-bold ${done ? 'text-emerald-400' : 'text-primary'}`}>
                    {Math.round(progress * 100)}%
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent className="p-6 md:p-7 pt-6 space-y-4">
                <div className="flex items-start gap-4">
                <ProgressRing
                  value={progress * 100}
                  status={done ? 'complete' : error && !done ? 'error' : 'running'}
                  size={72}
                  label="Training"
                />
                <div className="flex-1 space-y-4">
                {/* Progress bar */}
                <div className={`w-full bg-muted rounded-full h-2.5 overflow-hidden ${running ? 'animate-progress-glow' : ''}`}>
                  <div
                    className="h-full rounded-full transition-all duration-500 ease-out relative overflow-hidden"
                    style={{
                      width: `${progress * 100}%`,
                      background: error && !done
                        ? 'var(--destructive)'
                        : done
                          ? 'var(--success)'
                          : 'linear-gradient(90deg, var(--primary), #a78bfa)',
                    }}
                  >
                    {running && <div className="absolute inset-0 animate-shimmer" />}
                  </div>
                </div>

                {/* Log output */}
                <div className="bg-accent/50 rounded-xl p-4 max-h-80 overflow-y-auto font-mono text-xs space-y-1 border border-white/[0.06]">
                  {logs.map((log, i) => (
                    <div
                      key={i}
                      className={
                        log.type === 'error'
                          ? 'text-red-400'
                          : log.type === 'complete'
                          ? 'text-emerald-400 font-semibold'
                          : log.type === 'warning'
                          ? 'text-amber-400'
                          : log.type === 'info'
                          ? 'text-primary'
                          : log.type === 'loss'
                          ? 'text-amber-400'
                          : 'text-muted-foreground/80'
                      }
                    >
                      <span className="text-muted-foreground/40 mr-2 select-none">
                        {log.progress !== undefined ? `[${Math.round(log.progress * 100)}%]` : '[---]'}
                      </span>
                      {log.message}
                    </div>
                  ))}
                  {running && (
                    <div className="flex items-center gap-2 text-primary">
                      <div className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
                      Training...
                    </div>
                  )}
                </div>
                </div>
                </div>
              </CardContent>
            </Card>
          ) : (
            <Card className="animate-fade-in-up relative overflow-hidden">
              <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-violet-500 via-violet-500/60 to-transparent" />
              <CardContent className="p-8 md:p-10 text-center">
                <div className="h-16 w-16 rounded-2xl bg-gradient-to-br from-violet-500/20 to-violet-500/5 shadow-sm shadow-violet-500/10 flex items-center justify-center mx-auto mb-5">
                  <Sparkles className="h-7 w-7 text-violet-400" />
                </div>
                <h2 className="text-lg font-bold mb-1">Teach your model something new</h2>
                <p className="text-sm text-muted-foreground mb-5 leading-relaxed max-w-sm mx-auto">Three quick steps. Progress, a live loss chart and logs will appear here.</p>
                <ol className="mx-auto max-w-sm space-y-2 text-left text-sm">
                  {[
                    ['Pick a model', 'The AI you want to improve.'],
                    ['Add your data', 'Examples of good answers — let the AI write them.'],
                    ['Press Start training', 'It runs on this server; you can leave and come back.'],
                  ].map(([t, d], i) => (
                    <li key={t} className="flex items-start gap-3 rounded-xl bg-white/[0.03] px-3 py-2.5">
                      <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-bold text-primary">{i + 1}</span>
                      <span><span className="font-semibold">{t}</span><span className="block text-xs text-muted-foreground">{d}</span></span>
                    </li>
                  ))}
                </ol>
              </CardContent>
            </Card>
          )}

          {/* Loss Chart */}
          {lossData.length > 1 && (
            <Card className="animate-fade-in-up overflow-hidden">
              <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-emerald-500 via-emerald-500/60 to-transparent" />
              <CardHeader className="border-b border-white/[0.06]">
                <CardTitle className="text-sm flex items-center gap-2">
                  <div className="h-7 w-7 rounded-lg bg-emerald-500/10 flex items-center justify-center">
                    <Layers className="h-3.5 w-3.5 text-emerald-400" />
                  </div>
                  Training Loss
                  {lossData.length > 0 && (
                    <Badge variant="outline" className="ml-auto text-[10px]">
                      Latest: {lossData[lossData.length - 1].loss.toFixed(4)}
                    </Badge>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent className="p-6 md:p-7 pt-6">
                <div className="h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={lossData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" opacity={0.3} />
                      <XAxis
                        dataKey="step"
                        stroke="var(--muted-foreground)"
                        fontSize={10}
                        tickLine={false}
                        axisLine={false}
                      />
                      <YAxis
                        stroke="var(--muted-foreground)"
                        fontSize={10}
                        tickLine={false}
                        axisLine={false}
                        domain={['auto', 'auto']}
                      />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: 'var(--card)',
                          border: '1px solid var(--border)',
                          borderRadius: '12px',
                          fontSize: '12px',
                          boxShadow: '0 4px 12px var(--shadow-color)',
                        }}
                        labelFormatter={(label) => `Step ${label}`}
                      />
                      <Line
                        type="monotone"
                        dataKey="loss"
                        stroke="var(--success)"
                        strokeWidth={2}
                        dot={false}
                        activeDot={{ r: 4, fill: 'var(--success)' }}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Completion Card */}
          {done && (
            <Card className="border-emerald-500/20 animate-celebrate overflow-hidden">
              <div className="h-px w-full bg-gradient-to-r from-emerald-500 via-emerald-400 to-emerald-500" />
              <CardContent className="p-6 md:p-7">
                <div className="flex flex-col gap-4">
                  <div className="flex items-center gap-4">
                    <AnimatedCheck size={48} delay={200} />
                    <div>
                      <p className="text-sm font-bold text-emerald-400">Finetuning Complete</p>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {finalResult?.total_time ? `${finalResult.total_time}s` : ''}{finalResult?.final_loss ? ` — Final loss: ${(finalResult.final_loss as number).toFixed(4)}` : ''}{finalResult?.size_mb ? ` — ${finalResult.size_mb} MB` : ''}
                      </p>
                    </div>
                  </div>

                  {/* Merge warning — LoRA adapters can't be quantized directly */}
                  {!mergeAdapters && finetuneType !== 'full' && !finalResult?.merged && (
                    <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 flex items-start gap-3">
                      <AlertCircle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
                      <div>
                        <p className="text-xs font-medium text-amber-500">LoRA adapters only — not quantizable</p>
                        <p className="text-[11px] text-muted-foreground mt-0.5">
                          LoRA adapters are weight deltas, not a complete model. To quantize, re-run finetuning with &quot;Merge adapters&quot; enabled, or deploy the adapters directly.
                        </p>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-col sm:flex-row gap-2">
                    {(mergeAdapters || finetuneType === 'full' || finalResult?.merged) ? (
                      <Button
                        size="lg"
                        className="flex-1 bg-emerald-500 hover:bg-emerald-600 text-white border-0 shadow-md shadow-emerald-500/20"
                        onClick={() => {
                          const mergedDir = finalResult?.merged_dir || outputDir;
                          if (mergedDir) {
                            sessionStorage.setItem('nexus-finetuned', JSON.stringify({
                              path: mergedDir,
                              model: selectedModel,
                              method: finetuneType,
                            }));
                          }
                          // Update recommendation to match the finetuned model (overrides stale agent recommendation)
                          const modelName = SUPPORTED_MODELS.find(m => m.repoId === selectedModel)?.name || selectedModel.split('/').pop() || selectedModel;
                          sessionStorage.setItem('nexus-recommendation', `4-bit GGUF ${modelName}`);
                          sessionStorage.setItem('nexus-autostart-quantize', 'true');
                          goToQuantize();
                        }}
                      >
                        <Layers className="h-4 w-4 mr-2" />
                        Quantize This Model
                        <ArrowRight className="h-4 w-4 ml-1" />
                      </Button>
                    ) : (
                      <Button
                        size="lg"
                        variant="outline"
                        className="flex-1"
                        onClick={() => {
                          setMergeAdapters(true);
                          setDone(false);
                          setError(null);
                          setLogs([]);
                          setProgress(0);
                          setLossData([]);
                        }}
                      >
                        <RotateCcw className="h-4 w-4 mr-2" />
                        Re-run with Merge
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="lg"
                      className="flex-1"
                      onClick={() => router.push('/deploy')}
                    >
                      <Rocket className="h-4 w-4 mr-2" />
                      Deploy Directly
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Error Retry */}
          {error && !done && !running && (
            <Card className="border-destructive/20 animate-scale-in overflow-hidden">
              <div className="h-px w-full bg-destructive" />
              <CardContent className="p-6 md:p-7 text-center">
                <div className="h-12 w-12 rounded-2xl bg-gradient-to-br from-red-500/20 to-red-500/5 shadow-sm shadow-red-500/10 flex items-center justify-center mx-auto mb-4">
                  <AlertCircle className="h-6 w-6 text-destructive" />
                </div>
                <p className="text-sm text-destructive font-medium mb-1">Finetuning Failed</p>
                <p className="text-xs text-muted-foreground mb-5">{error}</p>
                <Button onClick={() => startFinetuning()} disabled={!canStart}>
                  <RotateCcw className="h-4 w-4 mr-2" />
                  Retry Finetuning
                </Button>
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
