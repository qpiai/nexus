import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import '@/lib/device-store';
import {
  LIMITS,
  cancelJob,
  createJob,
  dispatchJob,
  getJob,
  listJobs,
  type JobKind,
  type JobPromptItem,
} from '@/lib/device-jobs';

export const dynamic = 'force-dynamic';

interface RegisteredDevice {
  id: string;
  userId: string;
  status: string;
}

function findOwnedDevice(deviceId: string, userId: string): RegisteredDevice | null {
  const registry = (globalThis as Record<string, unknown>).__nexus_devices as
    | Map<string, RegisteredDevice>
    | undefined;
  const dev = registry?.get(deviceId);
  // Owner only — no admin override for running code/prompts on someone's device.
  return dev && dev.userId === userId ? dev : null;
}

/**
 * POST /api/mobile/jobs
 * { deviceId, kind: 'prompt'|'eval', model?, prompts?: string[], items?: JobPromptItem[],
 *   system?, maxTokens?, temperature?, repeat? }
 * `prompts` is shorthand for items without checks. `repeat` re-runs the item list N times
 * (useful for sustained-load / thermal tests).
 */
export async function POST(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  // Device tokens may report results but must not be able to dispatch work.
  if (user.type === 'device') {
    return NextResponse.json({ error: 'Device tokens cannot create jobs' }, { status: 403 });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const deviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
  if (!deviceId || !findOwnedDevice(deviceId, user.userId)) {
    return NextResponse.json({ error: 'Device not found' }, { status: 404 });
  }

  const kind: JobKind = body.kind === 'eval' ? 'eval' : 'prompt';
  const system = typeof body.system === 'string' ? body.system.slice(0, LIMITS.maxPromptChars) : undefined;

  let items: JobPromptItem[] = [];
  if (Array.isArray(body.items)) {
    items = (body.items as Record<string, unknown>[]).map((it, i) => ({
      id: typeof it.id === 'string' && it.id ? it.id.slice(0, 50) : `p${i + 1}`,
      prompt: typeof it.prompt === 'string' ? it.prompt : '',
      system: typeof it.system === 'string' ? it.system.slice(0, LIMITS.maxPromptChars) : system,
      expectContains: typeof it.expectContains === 'string' ? it.expectContains.slice(0, 500) : undefined,
      expectRegex: typeof it.expectRegex === 'string' ? it.expectRegex.slice(0, 500) : undefined,
    }));
  } else if (Array.isArray(body.prompts)) {
    items = (body.prompts as unknown[]).map((p, i) => ({
      id: `p${i + 1}`,
      prompt: typeof p === 'string' ? p : '',
      system,
    }));
  }

  const repeat = Math.max(1, Math.min(50, Math.floor(Number(body.repeat) || 1)));
  if (repeat > 1) {
    const base = items;
    items = [];
    for (let r = 1; r <= repeat; r++) {
      for (const it of base) items.push({ ...it, id: `${it.id}#${r}` });
    }
  }

  items = items.filter((it) => it.prompt.trim().length > 0);
  if (items.length === 0) {
    return NextResponse.json({ error: 'Provide at least one non-empty prompt' }, { status: 400 });
  }
  if (items.length > LIMITS.maxItems) {
    return NextResponse.json({ error: `Too many prompts (max ${LIMITS.maxItems} after repeat)` }, { status: 400 });
  }
  if (items.some((it) => it.prompt.length > LIMITS.maxPromptChars)) {
    return NextResponse.json({ error: `Prompt too long (max ${LIMITS.maxPromptChars} chars)` }, { status: 400 });
  }
  for (const it of items) {
    if (it.expectRegex) {
      try { new RegExp(it.expectRegex); } catch {
        return NextResponse.json({ error: `Invalid expectRegex in item ${it.id}` }, { status: 400 });
      }
    }
  }

  const maxTokens = Math.max(1, Math.min(LIMITS.maxTokens, Math.floor(Number(body.maxTokens) || 256)));
  const temperature = Math.max(0, Math.min(2, Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : 0));
  const model = typeof body.model === 'string' && body.model ? body.model.slice(0, 200) : undefined;

  // Optional: where the device can fetch the model if it doesn't have it — only this server's own download
  // route, with the SHA-256 the device must verify.
  const ms = body.modelSource as Record<string, unknown> | undefined;
  const modelSource = ms && typeof ms.url === 'string' && ms.url.startsWith('/api/quantization/download?')
    && typeof ms.sha256 === 'string' && /^[0-9a-f]{64}$/.test(ms.sha256) && Number.isFinite(Number(ms.size))
    ? { url: ms.url.slice(0, 300), sha256: ms.sha256, size: Number(ms.size) } : undefined;

  const validSource = (src: unknown, mustHave?: string) => {
    const x = src as Record<string, unknown> | undefined;
    return x && typeof x.url === 'string' && x.url.startsWith('/api/quantization/download?') && (!mustHave || x.url.includes(mustHave))
      && typeof x.sha256 === 'string' && /^[0-9a-f]{64}$/.test(x.sha256) && Number.isFinite(Number(x.size))
      ? { url: x.url.slice(0, 300), sha256: x.sha256, size: Number(x.size) } : undefined;
  };
  const projectorSource = validSource(body.projectorSource, 'projector=1');

  // Pictures for vision tests: size-limited, and only text (base64) is accepted.
  const withImages = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
  let imageCount = 0, imageChars = 0;
  for (let i = 0; i < items.length; i++) {
    const img = withImages[i]?.image;
    if (typeof img === 'string' && img.length > 0) {
      if (img.length > LIMITS.maxImageChars) return NextResponse.json({ error: `Picture in item ${items[i].id} is too large (max ${Math.round(LIMITS.maxImageChars / 1000)} KB as base64)` }, { status: 400 });
      imageChars += img.length;
      if (imageChars > LIMITS.maxJobImageChars) return NextResponse.json({ error: `The pictures in this job add up to ${Math.round(imageChars / 1000)} KB; the phone takes at most ${Math.round(LIMITS.maxJobImageChars / 1000)} KB per job. Send fewer or smaller pictures per job.` }, { status: 400 });
      if (++imageCount > LIMITS.maxImages) return NextResponse.json({ error: `Too many pictures (max ${LIMITS.maxImages})` }, { status: 400 });
      items[i] = { ...items[i], image: img };
    }
  }

  // Engine settings for ablation runs: whitelisted and clamped.
  const eo = body.engine as Record<string, unknown> | undefined;
  const clampInt = (v: unknown, lo: number, hi: number) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Math.floor(Number(v)))) : undefined);
  const engine = eo && typeof eo === 'object' ? {
    threads: clampInt(eo.threads, 1, 16), threadsBatch: clampInt(eo.threadsBatch, 1, 16), ctx: clampInt(eo.ctx, 512, 16384), batch: clampInt(eo.batch, 32, 2048), ubatch: clampInt(eo.ubatch, 32, 2048),
    flash: eo.flash === undefined ? undefined : clampInt(eo.flash, -1, 1),
    kv: eo.kv === 'q8_0' || eo.kv === 'q4_0' ? (eo.kv as 'q8_0' | 'q4_0') : eo.kv === 'f16' ? ('f16' as const) : undefined,
    mmap: typeof eo.mmap === 'boolean' ? eo.mmap : undefined,
    backend: ['jni', 'server', 'server-base', 'server-fast', 'ollama'].includes(String(eo.backend)) ? (eo.backend as 'jni' | 'server' | 'server-base' | 'server-fast' | 'ollama') : undefined,
  } : undefined;
  const cleanEngine = engine ? Object.fromEntries(Object.entries(engine).filter(([, v]) => v !== undefined)) : undefined;

  const job = createJob({ userId: user.userId, deviceId, kind, model, items, params: { maxTokens, temperature },
    ...(modelSource ? { modelSource } : {}), ...(projectorSource ? { projectorSource } : {}), ...(cleanEngine && Object.keys(cleanEngine).length ? { engine: cleanEngine } : {}) });
  const delivered = dispatchJob(job);

  return NextResponse.json({
    id: job.id,
    status: job.status,
    delivered,
    message: delivered
      ? 'Job sent to device'
      : 'Device not connected — job queued and will run when it reconnects',
    total: items.length,
  });
}

/** GET /api/mobile/jobs            → list your jobs (optional ?deviceId=)
 *  GET /api/mobile/jobs?id=<jobId> → one job incl. results */
export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { searchParams } = new URL(req.url);
  const id = searchParams.get('id');
  if (id) {
    const job = getJob(id);
    if (!job || job.userId !== user.userId) {
      return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    }
    return NextResponse.json({ job });
  }

  const deviceId = searchParams.get('deviceId') || undefined;
  const list = listJobs(user.userId, deviceId).map((j) => ({
    id: j.id,
    deviceId: j.deviceId,
    kind: j.kind,
    model: j.model,
    status: j.status,
    createdAt: j.createdAt,
    finishedAt: j.finishedAt,
    total: j.items.length,
    completed: j.results.length,
    progress: j.progress,
    summary: j.summary,
    error: j.error,
  }));
  return NextResponse.json({ jobs: list });
}

/** DELETE /api/mobile/jobs?id=<jobId> → cancel */
export async function DELETE(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const id = new URL(req.url).searchParams.get('id');
  const job = id ? getJob(id) : undefined;
  if (!job || job.userId !== user.userId) {
    return NextResponse.json({ error: 'Job not found' }, { status: 404 });
  }
  cancelJob(job);
  return NextResponse.json({ id: job.id, status: job.status });
}
