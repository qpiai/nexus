'use client';

import {
  createContext, useContext, useState, useRef, useCallback, useEffect, useMemo,
  type ReactNode, type FormEvent, type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useRouter } from 'next/navigation';
import {
  Bot, X, Send, Trash2, Loader2, CheckCircle2, XCircle, Maximize2, Minimize2,
  ShieldCheck, ShieldAlert, ChevronDown, ChevronRight, Wrench, Sparkles, Square,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn, generateId } from '@/lib/utils';
import { Markdown } from '@/components/markdown';

// ---- Provider (used by layout and toggle) ----

interface AgentChatContextType {
  isOpen: boolean;
  togglePanel: () => void;
  openPanel: () => void;
  closePanel: () => void;
}

const AgentChatContext = createContext<AgentChatContextType>({
  isOpen: false,
  togglePanel: () => {},
  openPanel: () => {},
  closePanel: () => {},
});

export function useAgentChat() {
  return useContext(AgentChatContext);
}

export function AgentChatProvider({ children }: { children: ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    try {
      if (sessionStorage.getItem('nexus-agent-open') === 'true') setIsOpen(true);
    } catch { /* storage unavailable */ }
  }, []);

  const setOpen = useCallback((open: boolean) => {
    setIsOpen(open);
    try { sessionStorage.setItem('nexus-agent-open', String(open)); } catch { /* ignore */ }
  }, []);

  const togglePanel = useCallback(() => setIsOpen(prev => {
    const next = !prev;
    try { sessionStorage.setItem('nexus-agent-open', String(next)); } catch { /* ignore */ }
    return next;
  }), []);

  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key === '.') {
        e.preventDefault();
        togglePanel();
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [togglePanel]);

  const value = useMemo(
    () => ({ isOpen, togglePanel, openPanel: () => setOpen(true), closePanel: () => setOpen(false) }),
    [isOpen, togglePanel, setOpen],
  );

  return <AgentChatContext.Provider value={value}>{children}</AgentChatContext.Provider>;
}

// ---- Types ----

interface TraceEvent {
  type: string;
  text?: string;
  tool?: string;
  ok?: boolean;
  error?: string;
  args?: unknown;
  approved?: boolean;
  action?: string;
  reason?: string;
}

interface PendingApproval {
  callId: string;
  tool: string;
  args: unknown;
  risk: string;
  summary: string;
  reason: string;
}

interface UiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  runId?: string;
  pending?: PendingApproval | null;
  events?: TraceEvent[];
  error?: string;
  stopped?: boolean;
}

type Mode = 'ask' | 'auto';

const SUGGESTIONS = [
  'Which models can I chat with right now?',
  'What model should I run on an 8 GB laptop with no GPU?',
  'Is GGUF 7-bit SmolLM2 1.7B OK for a 4 GB phone?',
  'What jobs are running?',
];

const TOOL_LABELS: Record<string, string> = {
  list_models: 'List models',
  quantize_status: 'Quantization status',
  finetune_status: 'Fine-tune status',
  list_datasets: 'List datasets',
  list_finetune_models: 'List fine-tuned models',
  list_vision_datasets: 'List vision datasets',
  list_vision_models: 'List vision models',
  list_deployments: 'List deployments',
  deployment_status: 'Deployment status',
  list_devices: 'List devices',
  active_tasks: 'Active tasks',
  recommend_models: 'Recommend models',
  verify_recommendation: 'Verify recommendation',
  navigate: 'Open page',
  stop_quantize: 'Stop quantization',
  start_deployment: 'Create deployment',
  stop_deployment: 'Stop deployment',
  vision_export: 'Export vision model',
  quantize_start: 'Start quantization',
  start_finetune: 'Start fine-tuning',
  vision_train: 'Start vision training',
};

const RISK_STYLE: Record<string, string> = {
  mutate: 'text-amber-300 border-amber-400/30 bg-amber-400/10',
  long_running: 'text-rose-300 border-rose-400/30 bg-rose-400/10',
};

function label(tool: string): string {
  return TOOL_LABELS[tool] ?? tool.replace(/_/g, ' ');
}

// ---- Small pieces ----

function StepTrace({ events, live }: { events: TraceEvent[]; live?: boolean }) {
  const [open, setOpen] = useState(false);
  const steps = events.filter(e => e.type === 'narration' || e.type === 'tool_result');
  if (steps.length === 0) return null;
  const toolCount = events.filter(e => e.type === 'tool_result').length;
  const failed = events.filter(e => e.type === 'tool_result' && e.ok === false).length;
  const isOpen = open || !!live;
  return (
    <div className="mt-2 min-w-0">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="flex max-w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-white/[0.04] hover:text-foreground"
        aria-expanded={isOpen}
      >
        {isOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
        <Wrench className="h-3 w-3 shrink-0" />
        <span className="truncate">
          Steps: {toolCount} tool call{toolCount === 1 ? '' : 's'}{failed ? `, ${failed} failed` : ''}
        </span>
      </button>
      {isOpen && (
        <ol className="mt-1 space-y-2 border-l border-white/[0.08] pl-3">
          {steps.map((e, i) =>
            e.type === 'narration' ? (
              <li key={i} className="min-w-0 text-[12px] text-muted-foreground">
                <Markdown className="text-[12px] text-muted-foreground">{e.text ?? ''}</Markdown>
              </li>
            ) : (
              <li key={i} className="min-w-0 text-[11px]">
                <div className="flex min-w-0 items-center gap-1.5">
                  {e.ok ? <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-400" /> : <XCircle className="h-3 w-3 shrink-0 text-red-400" />}
                  <span className="font-medium text-foreground/90">{label(e.tool ?? '')}</span>
                </div>
                {e.args !== undefined && e.args !== null && typeof e.args === 'object' && Object.keys(e.args).length > 0 && (
                  <code className="mt-0.5 block max-w-full overflow-x-auto whitespace-pre rounded bg-black/20 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    {JSON.stringify(e.args)}
                  </code>
                )}
                {!e.ok && e.error && <p className="mt-0.5 break-words text-red-300/90">{e.error}</p>}
              </li>
            ),
          )}
        </ol>
      )}
    </div>
  );
}

function ApprovalCard({
  pending, onDecide, busy,
}: { pending: PendingApproval; onDecide: (approve: boolean) => void; busy: boolean }) {
  const risky = pending.risk === 'long_running';
  return (
    <div className={cn('mt-2 min-w-0 rounded-lg border p-3', RISK_STYLE[pending.risk] ?? 'border-white/10 bg-white/[0.03]')}>
      <div className="flex items-start gap-2">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold text-foreground">Approval needed: {label(pending.tool)}</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {risky ? 'Starts long-running compute. ' : 'Changes platform state. '}
            The agent will not run this until you decide.
          </p>
          {pending.args !== null && typeof pending.args === 'object' && Object.keys(pending.args).length > 0 && (
            <pre className="mt-2 max-h-32 max-w-full overflow-auto rounded bg-black/30 p-2 font-mono text-[11px] text-foreground/80">
              {JSON.stringify(pending.args, null, 2)}
            </pre>
          )}
          <div className="mt-2.5 flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => onDecide(true)} className="nexus-gradient h-8 border-0 text-white">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
              Approve
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onDecide(false)} className="h-8">
              Decline
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Bubble({
  msg, onDecide, busy,
}: { msg: UiMessage; onDecide: (msg: UiMessage, approve: boolean) => void; busy: boolean }) {
  const isUser = msg.role === 'user';
  return (
    <div className={cn('flex min-w-0 gap-2', isUser ? 'justify-end' : 'justify-start')}>
      {!isUser && (
        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg nexus-gradient">
          <Bot className="h-3.5 w-3.5 text-white" />
        </div>
      )}
      <div
        className={cn(
          'min-w-0 max-w-[88%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed sm:max-w-[80%]',
          isUser
            ? 'bg-primary/15 text-foreground border border-primary/25 whitespace-pre-wrap break-words'
            : 'bg-white/[0.04] text-foreground border border-white/[0.06]',
        )}
      >
        {isUser ? (
          msg.content
        ) : msg.content ? (
          <Markdown>{msg.content}</Markdown>
        ) : msg.pending ? null : msg.error ? (
          <p className="text-red-300 break-words">{msg.error}</p>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-[12px] text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin text-primary" /> Working…
          </span>
        )}
        {msg.pending && <ApprovalCard pending={msg.pending} busy={busy} onDecide={approve => onDecide(msg, approve)} />}
        {!isUser && msg.stopped && (
          <p className="mt-2 inline-flex items-center gap-1.5 text-[11px] text-amber-300/90">
            <Square className="h-2.5 w-2.5 fill-current" /> Stopped. Partial answer shown above.
          </p>
        )}
        {!isUser && msg.events && <StepTrace events={msg.events} live={busy && msg.content === ''} />}
      </div>
    </div>
  );
}

// ---- Panel ----

export function AgentChatPanel() {
  const { isOpen, closePanel } = useAgentChat();
  const router = useRouter();

  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<Mode>('ask');
  const [fullscreen, setFullscreen] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Restore conversation for this browser session
  useEffect(() => {
    try {
      const stored = sessionStorage.getItem('nexus-agent-v2-messages');
      if (stored) {
        const parsed = JSON.parse(stored) as UiMessage[];
        if (Array.isArray(parsed)) setMessages(parsed);
      }
      const m = sessionStorage.getItem('nexus-agent-v2-mode');
      if (m === 'ask' || m === 'auto') setMode(m);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    try {
      sessionStorage.setItem('nexus-agent-v2-messages', JSON.stringify(messages.slice(-60)));
    } catch { /* ignore */ }
  }, [messages]);

  useEffect(() => {
    try { sessionStorage.setItem('nexus-agent-v2-mode', mode); } catch { /* ignore */ }
  }, [mode]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, busy]);

  useEffect(() => {
    if (isOpen) setTimeout(() => inputRef.current?.focus(), 250);
  }, [isOpen]);

  // Esc leaves full-screen first, then closes the panel
  useEffect(() => {
    if (!isOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        if (fullscreen) setFullscreen(false);
        else closePanel();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, fullscreen, closePanel]);

  // Lock page scroll while the panel covers the screen on phones or in full-screen
  useEffect(() => {
    if (!isOpen) return;
    const lock = fullscreen || window.matchMedia('(max-width: 639px)').matches;
    if (lock) {
      const prev = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => { document.body.style.overflow = prev; };
    }
  }, [isOpen, fullscreen]);

  const clearMessages = useCallback(() => {
    setMessages([]);
    try { sessionStorage.removeItem('nexus-agent-v2-messages'); } catch { /* ignore */ }
  }, []);

  /** Apply the trace's navigation requests in the browser. */
  const followNavigation = useCallback((events: TraceEvent[] | undefined) => {
    for (const e of events ?? []) {
      if (e.type === 'tool_result' && e.tool === 'navigate' && e.ok) {
        const path = (e.args as { path?: string } | undefined)?.path;
        if (typeof path === 'string' && path.startsWith('/')) router.push(path);
      }
    }
  }, [router]);

  /**
   * Stream one agent request (SSE). `target` is the assistant message being filled in.
   * Text arrives as 'text' events, trace steps as 'trace', and the final result as 'done'.
   * The abort controller is stored so the Stop button can cancel the request; the server stops too.
   */
  const streamAgent = useCallback(async (body: Record<string, unknown>, targetId: string) => {
    const controller = new AbortController();
    abortRef.current = controller;
    const update = (fn: (m: UiMessage) => UiMessage) =>
      setMessages(prev => prev.map(m => (m.id === targetId ? fn(m) : m)));
    try {
      const res = await fetch('/api/agent/v2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ task: 'chat', stream: true, ...body }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      // Text of the current model step. If the step calls tools, it becomes a 'narration' step in the trace.
      let stepText = '';
      let finished = false;
      while (!finished) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let event = 'message';
          let data = '';
          for (const line of raw.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (!data) continue;
          const payload = JSON.parse(data);
          if (event === 'text') {
            const delta = payload.delta as string;
            stepText += delta;
            update(m => ({ ...m, content: m.content + delta }));
          } else if (event === 'trace') {
            const e = payload as TraceEvent;
            if (e.type === 'model') {
              const calledTools = Number((e as unknown as { toolCallCount?: number }).toolCallCount ?? 0) > 0;
              if (calledTools && stepText.trim()) {
                const narration: TraceEvent = { type: 'narration', text: stepText.trim() };
                update(m => ({ ...m, content: '', events: [...(m.events ?? []), narration] }));
              }
              stepText = '';
            } else {
              update(m => ({ ...m, events: [...(m.events ?? []), e] }));
            }
          } else if (event === 'done') {
            const d = payload as { runId: string; text: string; pending: PendingApproval | null; events: TraceEvent[]; stopReason: string };
            update(m => ({
              ...m,
              runId: d.runId,
              pending: d.pending,
              content: d.text ? d.text : m.content,
              stopped: d.stopReason === 'cancelled' ? true : m.stopped,
            }));
            followNavigation(d.events);
            finished = true;
          } else if (event === 'error') {
            throw new Error((payload as { error?: string }).error || 'The agent failed.');
          }
        }
      }
      try { await reader.cancel(); } catch { /* already finished */ }
    } catch (err) {
      if (controller.signal.aborted) {
        update(m => ({ ...m, stopped: true, pending: null }));
      } else {
        update(m => ({ ...m, error: err instanceof Error ? err.message : 'The agent failed.' }));
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, [followNavigation]);

  const sendMessage = useCallback(async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    const history = messages
      .filter(m => (m.role === 'user' || m.role === 'assistant') && m.content && !m.error)
      .slice(-12)
      .map(m => ({ role: m.role, content: m.content }));
    const userMsg: UiMessage = { id: generateId(), role: 'user', content: trimmed };
    const pendingMsg: UiMessage = { id: generateId(), role: 'assistant', content: '', events: [] };
    setMessages(prev => [...prev, userMsg, pendingMsg]);
    setInput('');
    setBusy(true);
    try {
      await streamAgent({ message: trimmed, history, mode }, pendingMsg.id);
    } finally {
      setBusy(false);
    }
  }, [busy, messages, mode, streamAgent]);

  const decide = useCallback(async (msg: UiMessage, approve: boolean) => {
    if (!msg.runId || busy) return;
    setBusy(true);
    setMessages(prev => prev.map(m => (m.id === msg.id ? { ...m, pending: null } : m)));
    try {
      await streamAgent({ resume: { runId: msg.runId, approve } }, msg.id);
    } finally {
      setBusy(false);
    }
  }, [busy, streamAgent]);

  const stop = useCallback(() => { abortRef.current?.abort(); }, []);

  if (!isOpen) return null;

  const onSubmit = (e: FormEvent) => { e.preventDefault(); sendMessage(input); };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(input); }
  };

  return (
    <>
      {/* Backdrop on phones and in full-screen */}
      <div
        className={cn('fixed inset-0 z-40 bg-black/60 animate-fade-in', fullscreen ? '' : 'sm:hidden')}
        onClick={() => (fullscreen ? setFullscreen(false) : closePanel())}
      />

      <aside
        role="dialog"
        aria-label="Nexus agent"
        className={cn(
          'fixed z-50 flex flex-col bg-card/95 backdrop-blur-xl shadow-2xl',
          fullscreen
            ? 'inset-0'
            : 'inset-0 sm:inset-y-0 sm:left-auto sm:right-0 sm:w-[420px] sm:border-l sm:border-white/[0.06]',
          'h-[100dvh] max-h-[100dvh] min-w-0 overflow-hidden',
        )}
      >
        {/* Header */}
        <header className="relative flex h-14 shrink-0 items-center justify-between gap-2 border-b border-white/[0.06] px-3 sm:px-4">
          <div className="absolute inset-x-0 top-0 h-px nexus-gradient" />
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg nexus-gradient shadow-md shadow-primary/20">
              <Bot className="h-4 w-4 text-white" />
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-bold text-foreground">Nexus Agent</p>
              <p className="truncate text-[10px] text-muted-foreground">Local model · tools · approvals</p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <div className="mr-1 hidden rounded-lg border border-white/[0.08] p-0.5 text-[11px] sm:flex" role="radiogroup" aria-label="Approval mode">
              {(['ask', 'auto'] as Mode[]).map(m => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={mode === m}
                  onClick={() => setMode(m)}
                  className={cn('rounded-md px-2 py-1 capitalize transition-colors',
                    mode === m ? 'bg-primary/20 text-foreground' : 'text-muted-foreground hover:text-foreground')}
                >
                  {m === 'ask' ? 'Ask first' : 'Auto'}
                </button>
              ))}
            </div>
            {messages.length > 0 && (
              <Button variant="ghost" size="icon" onClick={clearMessages} className="h-8 w-8 text-muted-foreground hover:text-destructive" title="Clear conversation" aria-label="Clear conversation">
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            )}
            <Button variant="ghost" size="icon" onClick={() => setFullscreen(f => !f)} className="hidden h-8 w-8 text-muted-foreground hover:text-foreground sm:inline-flex" title={fullscreen ? 'Exit full screen (Esc)' : 'Full screen'} aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}>
              {fullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </Button>
            <Button variant="ghost" size="icon" onClick={closePanel} className="h-8 w-8 text-muted-foreground hover:text-foreground" aria-label="Close agent">
              <X className="h-4 w-4" />
            </Button>
          </div>
        </header>

        {/* Mobile mode switch */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/[0.04] px-3 py-1.5 sm:hidden">
          <span className="text-[11px] text-muted-foreground">Approvals</span>
          <div className="flex rounded-lg border border-white/[0.08] p-0.5 text-[11px]">
            {(['ask', 'auto'] as Mode[]).map(m => (
              <button key={m} type="button" onClick={() => setMode(m)} className={cn('rounded-md px-2.5 py-1 capitalize', mode === m ? 'bg-primary/20 text-foreground' : 'text-muted-foreground')}>
                {m === 'ask' ? 'Ask first' : 'Auto'}
              </button>
            ))}
          </div>
        </div>

        {/* Messages */}
        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
          <div className={cn('mx-auto flex w-full min-w-0 flex-col gap-4 p-3 sm:p-4', fullscreen && 'max-w-3xl p-6')}>
            {messages.length === 0 && (
              <div className="flex min-w-0 flex-col items-center gap-4 pt-6 text-center">
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl nexus-gradient shadow-lg shadow-primary/20">
                  <Sparkles className="h-7 w-7 text-white" />
                </div>
                <div>
                  <p className="text-sm font-semibold text-foreground">How can I help?</p>
                  <p className="mx-auto mt-1 max-w-[260px] text-xs leading-relaxed text-muted-foreground">
                    Recommend models for a device, check jobs, or start work. Anything that changes state or starts compute asks you first.
                  </p>
                </div>
                <div className="flex w-full min-w-0 flex-col gap-1.5">
                  {SUGGESTIONS.map(q => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => sendMessage(q)}
                      className="w-full min-w-0 rounded-xl border border-white/[0.06] bg-white/[0.03] px-3 py-2 text-left text-[12.5px] text-muted-foreground transition-colors hover:border-primary/30 hover:bg-white/[0.06] hover:text-foreground"
                    >
                      {q}
                    </button>
                  ))}
                </div>
                <p className="hidden text-[10px] text-muted-foreground/60 sm:block">Ctrl+. toggles this panel · Esc closes</p>
              </div>
            )}

            {messages.map(m => (
              <Bubble key={m.id} msg={m} busy={busy} onDecide={decide} />
            ))}
            <div ref={endRef} />
          </div>
        </div>

        {/* Composer */}
        <form onSubmit={onSubmit} className="shrink-0 border-t border-white/[0.06] p-2.5 sm:p-3">
          <div className={cn('mx-auto flex w-full min-w-0 items-end gap-2', fullscreen && 'max-w-3xl')}>
            <textarea
              ref={inputRef}
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder="Ask the agent…"
              rows={1}
              aria-label="Message the agent"
              className="max-h-32 min-h-[40px] min-w-0 flex-1 resize-none rounded-xl border border-white/[0.08] bg-[var(--input-bg)] px-3 py-2.5 text-[16px] leading-snug text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-primary/50 sm:text-sm"
            />
            {busy ? (
              <Button type="button" size="icon" onClick={stop} aria-label="Stop" title="Stop" className="h-10 w-10 shrink-0 border-0 bg-red-500/90 text-white hover:bg-red-500">
                <Square className="h-3.5 w-3.5 fill-current" />
              </Button>
            ) : (
              <Button type="submit" size="icon" disabled={!input.trim()} aria-label="Send" className="h-10 w-10 shrink-0 border-0 nexus-gradient text-white disabled:opacity-40">
                <Send className="h-4 w-4" />
              </Button>
            )}
          </div>
        </form>
      </aside>
    </>
  );
}
