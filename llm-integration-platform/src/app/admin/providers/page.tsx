'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { SettingsTabs } from '@/components/settings-tabs';
import { Header } from '@/components/header';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ArrowDown, ArrowLeft, ArrowUp, CheckCircle2, KeyRound, Loader2, Plus, RefreshCw, Trash2, XCircle, Zap } from 'lucide-react';

type ProviderType = 'openai' | 'anthropic' | 'google' | 'openai-compatible' | 'gateway';

interface ProviderView {
  name: string; label: string; type: ProviderType; baseURL?: string; models: string[]; enabled: boolean;
  hasKey: boolean; keyHint?: string; keySource: string; source: string; inChain: boolean; usable: boolean; problem?: string;
}
interface StatusRow { id: string; state: string; cooldownSeconds: number; calls: number; failures: number; lastError?: string; lastLatencyMs?: number }
interface State {
  chain: string[]; chainSource: string; providers: ProviderView[]; types: ProviderType[];
  presets: { name: string; label: string; keyEnv: string[]; docs?: string }[];
  status: StatusRow[]; updatedAt?: string; updatedBy?: string;
}

const inputCls = 'h-9 text-sm';

export default function ProvidersPage() {
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [chain, setChain] = useState<string[]>([]);
  const [edits, setEdits] = useState<Record<string, { baseURL?: string; models?: string; apiKey?: string; type?: ProviderType }>>({});
  const [tests, setTests] = useState<Record<string, { model: string; ok: boolean; latencyMs: number; reply?: string; error?: string }[] | string>>({});
  const [remote, setRemote] = useState<Record<string, string[] | string>>({});
  const [newP, setNewP] = useState({ name: '', type: 'openai-compatible' as ProviderType, baseURL: '', apiKey: '', models: '' });

  const load = useCallback(async () => {
    const res = await fetch('/api/llm/providers');
    const data = await res.json();
    if (!res.ok) { setError(data.error || 'Failed to load'); return; }
    setState(data);
    setChain(data.chain);
    setError(null);
  }, []);
  useEffect(() => { load(); }, [load]);

  const save = async (patch: unknown, label: string) => {
    setBusy(label); setError(null);
    try {
      const res = await fetch('/api/llm/providers', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      setState(data); setChain(data.chain); setEdits({});
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(null); }
  };

  const test = async (name: string) => {
    setBusy(`test:${name}`);
    const res = await fetch('/api/llm/providers/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    const data = await res.json();
    setTests(t => ({ ...t, [name]: data.problem ?? data.error ?? data.results }));
    setBusy(null);
  };

  const fetchModels = async (name: string) => {
    setBusy(`models:${name}`);
    const res = await fetch(`/api/llm/providers/models?name=${encodeURIComponent(name)}`);
    const data = await res.json();
    setRemote(r => ({ ...r, [name]: data.error ? `Could not list models: ${data.error}` : data.models }));
    setBusy(null);
  };

  const move = (i: number, d: -1 | 1) => setChain(c => {
    const n = [...c]; const j = i + d; if (j < 0 || j >= n.length) return c;
    [n[i], n[j]] = [n[j], n[i]]; return n;
  });

  const edit = (name: string, field: string, value: string) => setEdits(e => ({ ...e, [name]: { ...e[name], [field]: value } }));

  const saveProvider = (p: ProviderView) => {
    const e = edits[p.name] ?? {};
    const patch: Record<string, unknown> = {};
    if (e.type !== undefined) patch.type = e.type;
    if (e.baseURL !== undefined) patch.baseURL = e.baseURL || null;
    if (e.models !== undefined) patch.models = e.models.split(',').map(s => s.trim()).filter(Boolean);
    if (e.apiKey) patch.apiKey = e.apiKey;
    return save({ providers: { [p.name]: patch } }, `save:${p.name}`);
  };

  const statusFor = (name: string) => state?.status.filter(s => s.id.startsWith(`${name}:`)) ?? [];

  if (!state) {
    return (
      <>
        <Header title="AI providers" subtitle="Which LLMs power the agents" />
        <div className="p-6">{error ? <p className="text-red-400 text-sm">{error}</p> : <Loader2 className="h-5 w-5 animate-spin" />}</div>
      </>
    );
  }

  const configured = state.providers.filter(p => p.inChain || p.hasKey || p.source !== 'preset');
  const available = state.providers.filter(p => !chain.includes(p.name));

  return (
    <>
      <Header title="AI providers" subtitle="Which LLMs power the agents — changes apply immediately" />
      <SettingsTabs />
      <div className="p-4 md:p-6 space-y-6 max-w-5xl mx-auto">
        <Link href="/admin" className="text-xs text-muted-foreground inline-flex items-center gap-1 hover:text-foreground"><ArrowLeft className="h-3 w-3" /> Admin</Link>
        {error && <p className="text-sm text-red-400">{error}</p>}

        <Card>
          <CardHeader>
            <CardTitle>Fallback order</CardTitle>
            <CardDescription>
              Tried top to bottom; a failing or rate-limited provider is skipped automatically. Source: {state.chainSource === 'admin' ? 'this page' : state.chainSource === 'env' ? 'LLM_CHAIN in .env' : 'default'}.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {chain.map((name, i) => {
              const p = state.providers.find(x => x.name === name);
              return (
                <div key={name} className="flex items-center gap-2 rounded-lg border border-white/[0.06] px-3 py-2 text-sm">
                  <span className="w-5 text-muted-foreground">{i + 1}.</span>
                  <span className="font-medium flex-1">{p?.label ?? name} <span className="text-xs text-muted-foreground">({name})</span></span>
                  {p?.usable ? <span className="text-xs text-emerald-400">ready</span> : <span className="text-xs text-amber-400">{p?.problem ?? 'unknown'}</span>}
                  <Button size="icon" variant="ghost" onClick={() => move(i, -1)} aria-label="Move up"><ArrowUp className="h-4 w-4" /></Button>
                  <Button size="icon" variant="ghost" onClick={() => move(i, 1)} aria-label="Move down"><ArrowDown className="h-4 w-4" /></Button>
                  <Button size="icon" variant="ghost" onClick={() => setChain(c => c.filter(n => n !== name))} aria-label="Remove from chain"><Trash2 className="h-4 w-4" /></Button>
                </div>
              );
            })}
            <div className="flex flex-wrap gap-2 pt-2">
              <select className="h-9 rounded-lg border border-white/[0.08] bg-[var(--input-bg)] px-2 text-sm" defaultValue="" onChange={e => { if (e.target.value) setChain(c => [...c, e.target.value]); e.target.value = ''; }}>
                <option value="">Add provider to the chain…</option>
                {available.map(p => <option key={p.name} value={p.name}>{p.label} ({p.name}){p.usable ? '' : ` — ${p.problem}`}</option>)}
              </select>
              <Button size="sm" onClick={() => save({ chain }, 'chain')} disabled={busy === 'chain'}>
                {busy === 'chain' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}Save order
              </Button>
              {state.chainSource === 'admin' && <Button size="sm" variant="outline" onClick={() => save({ chain: null }, 'chain')}>Reset to .env</Button>}
            </div>
          </CardContent>
        </Card>

        <div className="space-y-4">
          {configured.map(p => {
            const e = edits[p.name] ?? {};
            const t = tests[p.name];
            const r = remote[p.name];
            return (
              <Card key={p.name}>
                <CardHeader>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <CardTitle>{p.label} <span className="text-xs font-normal text-muted-foreground">{p.name} · {p.type}</span></CardTitle>
                      <CardDescription>
                        {p.usable ? <span className="text-emerald-400">Ready</span> : <span className="text-amber-400">{p.problem}</span>}
                        {' · '}key: {p.hasKey ? `${p.keyHint} (${p.keySource === 'admin' ? 'stored encrypted' : `from ${p.keySource}`})` : 'none'}
                        {' · '}config: {p.source}
                      </CardDescription>
                    </div>
                    <div className="flex gap-2">
                      <Button size="sm" variant="outline" onClick={() => test(p.name)} disabled={busy === `test:${p.name}`}>
                        {busy === `test:${p.name}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}Test
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => save({ providers: { [p.name]: { enabled: !p.enabled } } }, `toggle:${p.name}`)}>
                        {p.enabled ? 'Disable' : 'Enable'}
                      </Button>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="grid gap-3 md:grid-cols-2">
                    <label className="text-xs text-muted-foreground space-y-1 block">Type
                      <select className="h-9 w-full rounded-lg border border-white/[0.08] bg-[var(--input-bg)] px-2 text-sm text-foreground" value={e.type ?? p.type} onChange={ev => edit(p.name, 'type', ev.target.value)}>
                        {state.types.map(ty => <option key={ty} value={ty}>{ty}</option>)}
                      </select>
                    </label>
                    <label className="text-xs text-muted-foreground space-y-1 block">Base URL
                      <Input className={inputCls} value={e.baseURL ?? p.baseURL ?? ''} placeholder="(provider default)" onChange={ev => edit(p.name, 'baseURL', ev.target.value)} />
                    </label>
                    <label className="text-xs text-muted-foreground space-y-1 block">Models (comma-separated, each is a fallback step)
                      <Input className={inputCls} value={e.models ?? p.models.join(', ')} onChange={ev => edit(p.name, 'models', ev.target.value)} />
                    </label>
                    <label className="text-xs text-muted-foreground space-y-1 block"><KeyRound className="h-3 w-3 inline mr-1" />New API key (stored encrypted, never shown again)
                      <Input className={inputCls} type="password" autoComplete="off" value={e.apiKey ?? ''} placeholder={p.hasKey ? 'leave empty to keep the current key' : 'paste key'} onChange={ev => edit(p.name, 'apiKey', ev.target.value)} />
                    </label>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" onClick={() => saveProvider(p)} disabled={!edits[p.name] || busy === `save:${p.name}`}>
                      {busy === `save:${p.name}` && <Loader2 className="h-3.5 w-3.5 animate-spin" />}Save
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => fetchModels(p.name)} disabled={busy === `models:${p.name}`}>
                      {busy === `models:${p.name}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}List available models
                    </Button>
                    {p.keySource === 'admin' && (
                      <Button size="sm" variant="ghost" onClick={() => save({ providers: { [p.name]: { apiKey: null } } }, `clear:${p.name}`)}>Remove stored key</Button>
                    )}
                    {p.source === 'admin' && !p.inChain && (
                      <Button size="sm" variant="ghost" onClick={() => save({ providers: { [p.name]: { remove: true } } }, `rm:${p.name}`)}>Delete provider</Button>
                    )}
                  </div>
                  {Array.isArray(r) && (
                    <div className="max-h-40 overflow-y-auto rounded-lg border border-white/[0.06] p-2 text-xs flex flex-wrap gap-1">
                      {r.map(m => (
                        <button key={m} className="rounded border border-white/[0.08] px-1.5 py-0.5 hover:bg-accent/40" onClick={() => {
                          const cur = (edits[p.name]?.models ?? p.models.join(', ')).split(',').map(s => s.trim()).filter(Boolean);
                          if (!cur.includes(m)) edit(p.name, 'models', [...cur, m].join(', '));
                        }}>{m}</button>
                      ))}
                    </div>
                  )}
                  {typeof r === 'string' && <p className="text-xs text-amber-400">{r}</p>}
                  {typeof t === 'string' && <p className="text-xs text-amber-400">{t}</p>}
                  {Array.isArray(t) && t.map(x => (
                    <p key={x.model} className={`text-xs flex items-center gap-1.5 ${x.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                      {x.ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
                      {x.model}: {x.ok ? `replied "${x.reply}" in ${x.latencyMs} ms` : x.error}
                    </p>
                  ))}
                  {statusFor(p.name).map(s => (
                    <p key={s.id} className="text-[11px] text-muted-foreground">
                      {s.id}: {s.state}{s.cooldownSeconds ? ` (${s.cooldownSeconds}s)` : ''} · {s.calls} calls, {s.failures} failures{s.lastLatencyMs ? ` · last ${s.lastLatencyMs} ms` : ''}{s.lastError ? ` · last error: ${s.lastError}` : ''}
                    </p>
                  ))}
                </CardContent>
              </Card>
            );
          })}
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Add a provider</CardTitle>
            <CardDescription>Any OpenAI-compatible service (vLLM, LiteLLM, Together, DeepSeek, a new provider…) or OpenAI, Anthropic, Google, Vercel AI Gateway.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-3 md:grid-cols-2">
              <Input className={inputCls} placeholder="name, e.g. my-vllm or deepseek" value={newP.name} onChange={e => setNewP({ ...newP, name: e.target.value.toLowerCase() })} />
              <select className="h-9 rounded-lg border border-white/[0.08] bg-[var(--input-bg)] px-2 text-sm" value={newP.type} onChange={e => setNewP({ ...newP, type: e.target.value as ProviderType })}>
                {state.types.map(ty => <option key={ty} value={ty}>{ty}</option>)}
              </select>
              <Input className={inputCls} placeholder="Base URL (required for openai-compatible)" value={newP.baseURL} onChange={e => setNewP({ ...newP, baseURL: e.target.value })} />
              <Input className={inputCls} type="password" autoComplete="off" placeholder="API key (optional for local servers)" value={newP.apiKey} onChange={e => setNewP({ ...newP, apiKey: e.target.value })} />
              <Input className={`${inputCls} md:col-span-2`} placeholder="Models, comma-separated (or add later via “List available models”)" value={newP.models} onChange={e => setNewP({ ...newP, models: e.target.value })} />
            </div>
            <Button size="sm" disabled={!newP.name || busy === 'add'} onClick={async () => {
              await save({ providers: { [newP.name]: {
                type: newP.type, ...(newP.baseURL ? { baseURL: newP.baseURL } : {}), ...(newP.apiKey ? { apiKey: newP.apiKey } : {}),
                ...(newP.models ? { models: newP.models.split(',').map(s => s.trim()).filter(Boolean) } : {}),
              } } }, 'add');
              setNewP({ name: '', type: 'openai-compatible', baseURL: '', apiKey: '', models: '' });
            }}>
              <Plus className="h-3.5 w-3.5" />Add provider
            </Button>
            <p className="text-[11px] text-muted-foreground">
              Built-in presets (just add the key): {state.presets.map(p => p.label).join(', ')}.
              {state.updatedAt && ` Last changed ${new Date(state.updatedAt).toLocaleString()} by ${state.updatedBy}.`}
            </p>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
