'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { SettingsTabs } from '@/components/settings-tabs';
import { Header } from '@/components/header';
import { Copy, Check, KeyRound, Power, Plug, Trash2, Loader2, Send, AlertTriangle, Zap, BookOpen, Compass, CheckCircle2, Circle, Smartphone, Server } from 'lucide-react';
import { cn } from '@/lib/utils';
import { InfoTip } from '@/components/ui/info-tip';
import { Tour, useFirstVisit, type TourStep } from '@/components/ui/tour';

interface GModel { id: string; sizeMB: number; exposed: boolean; state: 'running' | 'loading' | 'stopped'; active: number; idleSeconds?: number; fitsNow: boolean }
interface GDevice { id: string; name: string; model: string; platform: string }
interface GKey { id: string; name: string; prefix: string; scopes: string[]; models: string[]; rpm: number; maxConcurrent: number; createdAt: number; lastUsedAt?: number; revokedAt?: number; requests: number; promptTokens: number; completionTokens: number }

const ago = (t?: number) => { if (!t) return 'never'; const s = Math.round((Date.now() - t) / 1000); return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };
const fmt = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

const TOUR: TourStep[] = [
  { target: 'steps', title: 'Three steps to use your models anywhere', body: 'Turn on a model, create a key, then paste two values into your app. The checklist ticks itself off as you go.' },
  { target: 'models', title: 'Switch models on and off', body: 'The power switch exposes a model to your apps and loads it into memory. Off means no app can reach it and it uses no memory.' },
  { target: 'wake', title: 'Wake on request', body: 'When this is on, a model that is switched on but asleep starts by itself when the first request arrives (the first answer takes a few seconds longer).' },
  { target: 'devices', title: 'Your own devices', body: 'Models running in the Nexus desktop app can be shared here too, so your apps can use your laptop’s model through this server.' },
  { target: 'keys', title: 'API keys', body: 'A key is a password for apps. Give each app its own key so you can see its usage and switch it off without affecting the others.' },
  { target: 'connect', title: 'Connect an app', body: 'Pick your app and copy the ready-made settings. OpenClaw, the OpenAI SDKs and most AI tools only need the address, a key and a model name.' },
  { target: 'try', title: 'Try it here', body: 'Send a message with your key to check everything works before you set up your app.' },
];

function CopyButton({ text, label }: { text: string; label?: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button onClick={async () => { try { await navigator.clipboard.writeText(text); setOk(true); setTimeout(() => setOk(false), 1500); } catch { /* clipboard blocked */ } }}
      className="inline-flex items-center gap-1.5 rounded-md border border-white/10 px-2 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-white/5">
      {ok ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}{ok ? 'Copied' : label ?? 'Copy'}
    </button>
  );
}

function PowerSwitch({ m, onToggle, busy }: { m: GModel; onToggle: () => void; busy: boolean }) {
  const loading = m.state === 'loading' || busy;
  const on = m.state === 'running' || (m.exposed && m.state !== 'loading');
  return (
    <button onClick={onToggle} disabled={loading} role="switch" aria-checked={on} aria-label={on ? `Turn ${m.id} off` : `Turn ${m.id} on`}
      className={cn('relative h-8 w-16 shrink-0 rounded-full border transition-colors disabled:cursor-wait focus:outline-none focus-visible:ring-2 focus-visible:ring-primary', on ? 'bg-emerald-500/25 border-emerald-400/50' : 'bg-white/5 border-white/15')}>
      <span className={cn('absolute top-0.5 h-6 w-6 rounded-full grid place-items-center transition-all', on ? 'left-9 bg-emerald-400 text-black' : 'left-0.5 bg-white/20 text-white/70')}>
        {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5" />}
      </span>
    </button>
  );
}

function stateLine(m: GModel, autoLoad: boolean) {
  if (m.state === 'loading') return <span className="text-amber-300">Starting… loading into memory</span>;
  if (m.state === 'running') return <span className="text-emerald-300 flex items-center gap-1.5"><span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />On{m.active ? ` · answering ${m.active} request${m.active > 1 ? 's' : ''}` : ' · ready'}</span>;
  if (m.exposed) return <span className="text-sky-300">{autoLoad ? 'On · asleep, wakes on the first request' : 'Asleep · requests are refused until you start it'}</span>;
  return <span className="text-muted-foreground">Off · not reachable by apps</span>;
}

function Step({ n, done, title, hint }: { n: number; done: boolean; title: string; hint: string }) {
  return (
    <div className={cn('flex-1 min-w-[12rem] rounded-xl border p-3', done ? 'border-emerald-400/30 bg-emerald-500/[0.06]' : 'border-white/10 bg-card')}>
      <div className="flex items-center gap-2 text-sm font-medium">{done ? <CheckCircle2 className="h-4 w-4 text-emerald-400" /> : <Circle className="h-4 w-4 text-muted-foreground" />}<span className="text-muted-foreground">{n}.</span>{title}</div>
      <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

type AppTab = 'openclaw' | 'python' | 'js' | 'curl' | 'other';

export default function GatewayPage() {
  const [models, setModels] = useState<GModel[]>([]);
  const [devices, setDevices] = useState<GDevice[]>([]);
  const [meta, setMeta] = useState({ autoLoad: true, freeRamGB: 0, maxModels: 2, idleMinutes: 10, ctx: 16384 });
  const [keys, setKeys] = useState<GKey[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [name, setName] = useState('My app');
  const [scopes, setScopes] = useState<string[]>(['chat']);
  const [rpm, setRpm] = useState(60);
  const [tab, setTab] = useState<AppTab>('openclaw');
  const [base, setBase] = useState('');
  const [tryKey, setTryKey] = useState('');
  const [tryModel, setTryModel] = useState('');
  const [prompt, setPrompt] = useState('Say hello in five words.');
  const [reply, setReply] = useState('');
  const [sending, setSending] = useState(false);
  const [tourRun, setTourRun] = useFirstVisit('gateway');
  const abort = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    const [mr, kr] = await Promise.all([fetch('/api/gateway/models'), fetch('/api/gateway/keys')]);
    if (mr.status === 403) setForbidden(true);
    if (mr.ok) { const j = await mr.json(); setModels(j.models); setDevices(j.devices ?? []); setMeta({ autoLoad: j.autoLoad, freeRamGB: j.freeRamGB, maxModels: j.limits.maxModels, idleMinutes: j.limits.idleMinutes, ctx: j.limits.ctx }); }
    if (kr.ok) setKeys((await kr.json()).keys);
  }, []);
  useEffect(() => { setBase(window.location.origin); refresh(); const t = setInterval(refresh, 3000); return () => clearInterval(t); }, [refresh]);

  const post = async (body: unknown) => {
    const r = await fetch('/api/gateway/models', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Failed (${r.status})`);
  };
  const toggle = async (m: GModel) => {
    setErr(null); setBusy(m.id);
    try { await post({ model: m.id, action: m.exposed || m.state === 'running' ? 'hide' : 'load' }); } catch (e) { setErr((e as Error).message); }
    setBusy(null); refresh();
  };
  const createKey = async () => {
    setErr(null);
    const r = await fetch('/api/gateway/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, scopes, rpm }) });
    const j = await r.json();
    if (!r.ok) { setErr(j.error); return; }
    setSecret(j.secret); setTryKey(j.secret); refresh();
  };
  const revoke = async (id: string) => { await fetch(`/api/gateway/keys?id=${id}`, { method: 'DELETE' }); refresh(); };

  const live = useMemo(() => [...models.filter((m) => m.exposed || m.state !== 'stopped').map((m) => m.id), ...devices.map((d) => d.id)], [models, devices]);
  useEffect(() => { if ((!tryModel || !live.includes(tryModel)) && live[0]) setTryModel(live[0]); }, [live, tryModel]);
  const activeKeys = keys.filter((k) => !k.revokedAt);
  const url = `${base}/v1`;
  const key = secret ?? 'YOUR_NEXUS_KEY';
  const docModel = tryModel || live[0] || 'your-model-id';

  const openclaw = JSON.stringify({
    models: { mode: 'merge', providers: { nexus: {
      baseUrl: url, apiKey: key, api: 'openai-completions',
      models: (live.length ? live : [docModel]).map((id) => ({ id, name: `${id} (Nexus)`, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: id.includes('@') ? 4096 : meta.ctx, maxTokens: id.includes('@') ? 2048 : 4096 })),
    } } },
    agents: { defaults: { model: { primary: `nexus/${docModel}` } } },
  }, null, 2);
  const snippets: Record<AppTab, string> = {
    openclaw,
    python: `# pip install openai\nfrom openai import OpenAI\n\nclient = OpenAI(base_url="${url}", api_key="${key}")\nreply = client.chat.completions.create(\n    model="${docModel}",\n    messages=[{"role": "user", "content": "Hello!"}],\n)\nprint(reply.choices[0].message.content)`,
    js: `// npm install openai\nimport OpenAI from "openai";\n\nconst client = new OpenAI({ baseURL: "${url}", apiKey: "${key}" });\nconst reply = await client.chat.completions.create({\n  model: "${docModel}",\n  messages: [{ role: "user", content: "Hello!" }],\n});\nconsole.log(reply.choices[0].message.content);`,
    curl: `curl ${url}/chat/completions \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${docModel}","messages":[{"role":"user","content":"Hello!"}]}'`,
    other: `Provider / type:  OpenAI-compatible (or "OpenAI" with a custom base URL)\nBase URL:         ${url}\nAPI key:          ${key}\nModel:            ${docModel}`,
  };
  const tabInfo: Record<AppTab, { label: string; how: string }> = {
    openclaw: { label: 'OpenClaw', how: 'Merge this into ~/.openclaw/openclaw.json (or run "openclaw config edit"), then restart the gateway. Your Nexus models appear as nexus/<model>.' },
    python: { label: 'Python', how: 'Uses the official OpenAI library: only the address and key change.' },
    js: { label: 'JavaScript', how: 'Uses the official OpenAI library for Node.js or the browser.' },
    curl: { label: 'curl', how: 'A quick test from any terminal.' },
    other: { label: 'Any other app', how: 'Open WebUI, Continue, LangChain, LlamaIndex, n8n, Flowise, Jan, AnythingLLM and most AI tools: choose "OpenAI compatible" and fill in these values.' },
  };

  const send = async () => {
    setReply(''); setSending(true); abort.current = new AbortController();
    try {
      const r = await fetch('/v1/chat/completions', { method: 'POST', signal: abort.current.signal, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tryKey}` }, body: JSON.stringify({ model: tryModel, stream: true, max_tokens: 200, messages: [{ role: 'user', content: prompt }] }) });
      if (!r.ok || !r.body) { const j = await r.json().catch(() => ({})); setReply(`⚠ ${j.error?.message ?? r.status}`); }
      else {
        const rd = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
        for (;;) {
          const { done, value } = await rd.read(); if (done) break;
          buf += dec.decode(value, { stream: true }); const lines = buf.split('\n'); buf = lines.pop() ?? '';
          for (const l of lines) { if (!l.startsWith('data: ') || l.includes('[DONE]')) continue; try { const j = JSON.parse(l.slice(6)); if (j.error) setReply((x) => `${x}\n⚠ ${j.error.message}`); const d = j.choices?.[0]?.delta?.content; if (d) setReply((x) => x + d); } catch { /* partial */ } }
        }
      }
    } catch (e) { if ((e as Error).name !== 'AbortError') setReply(`⚠ ${(e as Error).message}`); }
    setSending(false); refresh();
  };

  return (
    <>
      <Header title="API access" subtitle="Use your models from your own apps" />
      <SettingsTabs />
      <Tour id="gateway" steps={TOUR} run={tourRun} onClose={() => setTourRun(false)} />
      <div className="px-4 md:px-6 lg:px-8 py-6 space-y-7 max-w-5xl">
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={() => setTourRun(true)} className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-1.5 text-sm hover:bg-white/5"><Compass className="h-4 w-4 text-primary" />Take the tour</button>
          <Link href="/gateway/docs" className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-1.5 text-sm hover:bg-white/5"><BookOpen className="h-4 w-4 text-primary" />Guide &amp; docs</Link>
        </div>
        {err && <div role="alert" className="flex items-center gap-2 rounded-lg border border-red-400/30 bg-red-500/10 px-3 py-2 text-sm text-red-200"><AlertTriangle className="h-4 w-4" />{err}</div>}

        <section data-tour="steps" className="flex flex-wrap gap-3">
          <Step n={1} done={live.length > 0} title="Turn on a model" hint="Use the power switch below." />
          <Step n={2} done={activeKeys.length > 0} title="Create a key" hint="One key per app is easiest." />
          <Step n={3} done={keys.some((k) => k.requests > 0)} title="Connect your app" hint="Copy the settings for your app." />
        </section>

        <section className="rounded-2xl border border-white/10 bg-card p-5">
          <div className="flex items-center gap-2 text-sm text-muted-foreground"><Plug className="h-4 w-4 text-primary" />Your API address <InfoTip text="Apps send their requests here. It speaks the same language as OpenAI's API, so apps built for OpenAI work by changing only this address and the key." /></div>
          <div className="mt-2 flex flex-wrap items-center gap-3"><code className="rounded-lg bg-black/30 px-3 py-2 text-sm md:text-base break-all">{url}</code><CopyButton text={url} /></div>
        </section>

        <section data-tour="models" className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 className="text-lg font-semibold flex items-center gap-2"><Server className="h-5 w-5 text-primary" />Models on this server</h2>
              <p className="text-xs text-muted-foreground">{meta.freeRamGB} GB memory free · up to {meta.maxModels} awake at once · idle models fall asleep after {meta.idleMinutes} min</p>
            </div>
            <label data-tour="wake" className="flex items-center gap-2 text-sm cursor-pointer select-none rounded-lg border border-white/10 px-3 py-1.5">
              <input type="checkbox" checked={meta.autoLoad} onChange={async (e) => { await post({ autoLoad: e.target.checked }); refresh(); }} className="accent-emerald-400" />
              <Zap className="h-4 w-4 text-amber-300" />Wake on request <InfoTip text="On: a model that is switched on but asleep starts automatically on the first request. Off: apps get a 'model is off' error until you start it here." />
            </label>
          </div>
          {forbidden && <p className="text-sm text-amber-300">Only admins can switch models on or off.</p>}
          {models.length === 0 && <p className="text-sm text-muted-foreground">No models on this server yet. Make one in Pipeline or download one with Model Scout.</p>}
          <div className="grid gap-2">
            {models.map((m) => (
              <div key={m.id} className={cn('flex items-center gap-4 rounded-xl border px-4 py-3 transition-colors', m.state === 'running' ? 'border-emerald-400/30 bg-emerald-500/[0.05]' : 'border-white/10 bg-card')}>
                <PowerSwitch m={m} busy={busy === m.id} onToggle={() => toggle(m)} />
                <div className="min-w-0 flex-1"><div className="font-medium truncate" title={m.id}>{m.id}</div><div className="text-xs">{stateLine(m, meta.autoLoad)}</div></div>
                <div className="text-right text-xs text-muted-foreground whitespace-nowrap">{(m.sizeMB / 1024).toFixed(1)} GB
                  {!m.fitsNow && m.state === 'stopped' && <div className="text-amber-300 flex items-center gap-1 justify-end"><AlertTriangle className="h-3 w-3" />not enough free memory</div>}</div>
              </div>
            ))}
          </div>
        </section>

        <section data-tour="devices" className="space-y-3">
          <h2 className="text-lg font-semibold flex items-center gap-2"><Smartphone className="h-5 w-5 text-primary" />Models on your devices <InfoTip text="A device shares only the model it has loaded, one request at a time, and only with keys from your account. The device owner can stop sharing at any time." /></h2>
          {devices.length === 0 ? (
            <p className="text-sm text-muted-foreground">None shared right now. In the Nexus desktop app open <b>Connect</b>, load a model, and switch on <b>Use this device from your own apps</b>.</p>
          ) : (
            <div className="grid gap-2">{devices.map((d) => (
              <div key={d.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-emerald-400/30 bg-emerald-500/[0.05] px-4 py-3">
                <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                <div className="min-w-0 flex-1"><div className="font-medium truncate">{d.model}</div><div className="text-xs text-muted-foreground">On {d.name}</div></div>
                <code className="text-xs text-muted-foreground break-all">{d.id}</code><CopyButton text={d.id} label="Copy name" />
              </div>))}</div>
          )}
        </section>

        <section data-tour="keys" className="space-y-3">
          <h2 className="text-lg font-semibold flex items-center gap-2"><KeyRound className="h-5 w-5 text-primary" />API keys <InfoTip text="A key is a password for an app. Anyone with the key can use your models, so keep it private. Revoke it to cut access instantly." /></h2>
          <div className="rounded-xl border border-white/10 bg-card p-4 flex flex-wrap items-end gap-3">
            <label className="text-xs text-muted-foreground">Name it after the app<input value={name} onChange={(e) => setName(e.target.value)} className="mt-1 block w-48 rounded-md border border-white/10 bg-black/20 px-2 py-1.5 text-sm text-foreground" /></label>
            <div className="text-xs text-muted-foreground"><span className="flex items-center gap-1">Allowed to use <InfoTip text="Models: chat with models. Agents: reserved for Nexus agents (coming soon)." /></span>
              <div className="mt-1 flex gap-1.5">{['chat', 'agents'].map((s) => (
                <button key={s} onClick={() => setScopes((x) => (x.includes(s) ? x.filter((y) => y !== s) : [...x, s]))} aria-pressed={scopes.includes(s)} className={cn('rounded-full border px-3 py-1 text-xs', scopes.includes(s) ? 'border-primary/60 bg-primary/15 text-foreground' : 'border-white/10 text-muted-foreground')}>{s === 'chat' ? 'Models' : 'Agents'}</button>))}</div></div>
            <label className="text-xs text-muted-foreground"><span className="flex items-center gap-1">Requests per minute <InfoTip text="A safety limit. If an app goes into a loop, it is slowed down instead of tying up the server." /></span><input type="number" min={1} max={6000} value={rpm} onChange={(e) => setRpm(Number(e.target.value))} className="mt-1 block w-24 rounded-md border border-white/10 bg-black/20 px-2 py-1.5 text-sm text-foreground" /></label>
            <button onClick={createKey} className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90">Create key</button>
          </div>
          {secret && (
            <div className="rounded-xl border border-emerald-400/40 bg-emerald-500/10 p-4">
              <div className="text-sm font-medium text-emerald-200">Copy your key now. For your safety it is shown only once.</div>
              <div className="mt-2 flex flex-wrap items-center gap-3"><code className="rounded-md bg-black/40 px-3 py-2 text-sm break-all">{secret}</code><CopyButton text={secret} /></div>
              <p className="mt-2 text-xs text-muted-foreground">It is already filled into the app settings and the test box below.</p>
              <button onClick={() => setSecret(null)} className="mt-2 text-xs text-muted-foreground underline">I saved it, hide it</button>
            </div>
          )}
          <div className="grid gap-2">
            {keys.map((k) => (
              <div key={k.id} className={cn('flex flex-wrap items-center gap-x-6 gap-y-1 rounded-xl border border-white/10 bg-card px-4 py-3', k.revokedAt && 'opacity-50')}>
                <div className="min-w-[10rem]"><div className="font-medium">{k.name}</div><div className="text-xs text-muted-foreground font-mono">{k.prefix}…</div></div>
                <div className="text-xs text-muted-foreground">{k.scopes.map((s) => (s === 'chat' ? 'Models' : 'Agents')).join(' + ')} · {k.rpm}/min</div>
                <div className="text-xs text-muted-foreground">{fmt(k.requests)} requests · {fmt(k.promptTokens + k.completionTokens)} tokens · used {ago(k.lastUsedAt)}</div>
                <div className="ml-auto">{k.revokedAt ? <span className="text-xs text-red-300">Revoked</span> : <button onClick={() => revoke(k.id)} className="inline-flex items-center gap-1 text-xs text-red-300 hover:text-red-200"><Trash2 className="h-3.5 w-3.5" />Revoke</button>}</div>
              </div>
            ))}
            {keys.length === 0 && <p className="text-sm text-muted-foreground">No keys yet.</p>}
          </div>
        </section>

        <section data-tour="connect" className="space-y-3">
          <h2 className="text-lg font-semibold">Connect an app</h2>
          <div className="rounded-xl border border-white/10 bg-card overflow-hidden">
            <div className="flex flex-wrap items-center gap-1 border-b border-white/10 px-2 py-1.5">
              {(Object.keys(tabInfo) as AppTab[]).map((t) => <button key={t} onClick={() => setTab(t)} className={cn('rounded-md px-3 py-1 text-xs', tab === t ? 'bg-white/10 text-foreground' : 'text-muted-foreground hover:text-foreground')}>{tabInfo[t].label}</button>)}
              <span className="ml-auto"><CopyButton text={snippets[tab]} /></span>
            </div>
            <p className="px-4 pt-3 text-xs text-muted-foreground">{tabInfo[tab].how}{!secret && ' Replace YOUR_NEXUS_KEY with a key you created.'}</p>
            <pre className="overflow-x-auto p-4 text-xs leading-relaxed">{snippets[tab]}</pre>
          </div>
        </section>

        <section data-tour="try" className="space-y-3">
          <h2 className="text-lg font-semibold">Try it</h2>
          <div className="rounded-xl border border-white/10 bg-card p-4 space-y-3">
            <div className="flex flex-wrap gap-3">
              <select aria-label="Model" value={tryModel} onChange={(e) => setTryModel(e.target.value)} className="rounded-md border border-white/10 bg-black/20 px-2 py-1.5 text-sm">{live.map((id) => <option key={id} value={id}>{id}</option>)}{live.length === 0 && <option value="">Turn a model on first</option>}</select>
              <input aria-label="API key" value={tryKey} onChange={(e) => setTryKey(e.target.value)} placeholder="Paste an API key (nxk_…)" className="flex-1 min-w-[14rem] rounded-md border border-white/10 bg-black/20 px-2 py-1.5 text-sm font-mono" />
            </div>
            <div className="flex gap-2">
              <input aria-label="Message" value={prompt} onChange={(e) => setPrompt(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !sending && tryKey && tryModel && send()} className="flex-1 rounded-md border border-white/10 bg-black/20 px-3 py-2 text-sm" />
              {sending ? <button onClick={() => abort.current?.abort()} className="rounded-md border border-white/15 px-3 text-sm">Stop</button>
                : <button disabled={!tryKey || !tryModel} onClick={send} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 text-sm text-primary-foreground disabled:opacity-40"><Send className="h-4 w-4" />Send</button>}
            </div>
            {(reply || sending) && <div className="rounded-lg bg-black/30 p-3 text-sm whitespace-pre-wrap min-h-[3rem]">{reply || <span className="text-muted-foreground">Waiting for the model… (an asleep model takes a few seconds to wake)</span>}</div>}
          </div>
        </section>
      </div>
    </>
  );
}
