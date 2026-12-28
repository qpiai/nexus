import { NextRequest, NextResponse } from 'next/server';
import { addDeviceMetrics, checkThresholds, DEFAULT_THRESHOLDS } from '@/lib/telemetry';
import type { MetricPoint } from '@/lib/telemetry';
import { getUserFromRequest } from '@/lib/auth';
import { updateFor } from '@/lib/releases';
import { drainPendingJobs, getJob, sanitizeResult, summarize, unackedJobPayloads } from '@/lib/device-jobs';
import { applyLiveValues, type DeviceProfile } from '@/lib/device-profile';
import { recordObservation, deviceClass, classifyFailure } from '@/lib/scout/observed';
import type { DeviceJob } from '@/lib/device-jobs';
import { markDevicesDirty } from '@/lib/device-store';

export const dynamic = 'force-dynamic';

// WebSocket is not natively supported in Next.js App Router API routes.
// This endpoint provides SSE-based communication as an alternative.

interface DeviceRegistration {
  id: string;
  userId: string;
  name: string;
  status: string;
  lastSeen: number;
  profile?: DeviceProfile;
  metrics?: {
    cpuUsage: number;
    memoryUsage: number;
    temperature: number;
    batteryLevel: number;
    tokensPerSec?: number;
    activeModel?: string;
    totalInferences?: number;
    totalTokens?: number;
    engineType?: string;
  };
  inferenceHistory?: Array<{
    timestamp: number;
    tokensPerSec: number;
    tokenCount: number;
    elapsed: number;
    memoryUsage: number;
    cpuUsage: number;
    model: string;
    engineType: string;
    inferenceMode: string;
  }>;
}

// Offline detection timeout (60 seconds)
const OFFLINE_TIMEOUT_MS = 180000; // phones that are idle report about once a minute (the OS slows background apps)

// Global map of device SSE send functions for pushing events from other routes
type SSESendFn = (event: string, data: unknown) => void;
const g = globalThis as Record<string, unknown>;
if (!g.__nexus_device_sse) {
  g.__nexus_device_sse = new Map<string, SSESendFn>();
}
const deviceSSE = g.__nexus_device_sse as Map<string, SSESendFn>;

// Pending deployments queue for devices not currently connected via SSE
if (!g.__nexus_pending_deploys) {
  g.__nexus_pending_deploys = new Map<string, Array<{ model: string; url: string; sizeMB: number }>>();
}
const pendingDeploys = g.__nexus_pending_deploys as Map<string, Array<{ model: string; url: string; sizeMB: number }>>;

function checkDeviceOfflineStatus(deviceRegistry: Map<string, DeviceRegistration>) {
  const now = Date.now();
  deviceRegistry.forEach((device) => {
    if (device.status !== 'offline' && (now - device.lastSeen) > OFFLINE_TIMEOUT_MS) {
      device.status = 'offline';
    }
  });
}

export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const deviceId = searchParams.get('deviceId');

  if (!deviceId) {
    return NextResponse.json(
      { error: 'Missing deviceId' },
      { status: 400 }
    );
  }

  const deviceRegistry = (globalThis as Record<string, unknown>).__nexus_devices as Map<string, DeviceRegistration> | undefined;

  if (!deviceRegistry || !deviceRegistry.has(deviceId)) {
    return NextResponse.json(
      { error: 'Device not registered' },
      { status: 404 }
    );
  }

  // Verify device belongs to user
  const device = deviceRegistry.get(deviceId)!;
  if (device.userId !== user.userId) {
    return NextResponse.json({ error: 'Device not found' }, { status: 404 });
  }

  // Check for offline devices
  checkDeviceOfflineStatus(deviceRegistry);

  // SSE stream for device communication
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;

      function send(event: string, data: unknown) {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          );
        } catch {
          closed = true;
        }
      }

      // Update device last seen
      const dev = deviceRegistry!.get(deviceId);
      if (dev) {
        dev.lastSeen = Date.now();
        dev.status = 'online';
      }

      // Padding defeats proxies that hold back the first small chunks of a stream.
      try { controller.enqueue(encoder.encode(`: ${' '.repeat(2048)}\n\n`)); } catch { closed = true; }
      send('connected', { deviceId, timestamp: Date.now() });

      // Register send function so other routes can push events to this device
      deviceSSE.set(deviceId, send);

      // Drain pending deployments for this device
      const pending = pendingDeploys.get(deviceId);
      if (pending && pending.length > 0) {
        for (const deploy of pending) {
          send('deploy', deploy);
        }
        pendingDeploys.delete(deviceId);
      }

      // Drain jobs queued while the device was offline
      drainPendingJobs(deviceId, send);

      // Send heartbeat every 30s and check offline status
      const heartbeat = setInterval(() => {
        if (closed) {
          clearInterval(heartbeat);
          deviceSSE.delete(deviceId);
          // Mark offline when heartbeat detects closed connection
          const d = deviceRegistry!.get(deviceId);
          // A dropped event stream is not "offline": phones behind tunnels poll instead. Only the silence
          // timeout (no message for OFFLINE_TIMEOUT_MS) marks a device offline.
          if (d && d.status !== 'offline' && Date.now() - d.lastSeen > OFFLINE_TIMEOUT_MS) {
            d.status = 'offline';
          }
          return;
        }

        // Check all devices for offline timeout
        checkDeviceOfflineStatus(deviceRegistry!);

        send('heartbeat', { timestamp: Date.now() });
      }, 15000);
    },
    cancel() {
      deviceSSE.delete(deviceId);
      // Mark device offline when SSE connection drops
      const dev = deviceRegistry?.get(deviceId);
      if (dev && Date.now() - dev.lastSeen > OFFLINE_TIMEOUT_MS) {
        dev.status = 'offline';
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

const finiteOrUndef = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v * 100) / 100 : undefined);

function sanitizeLoadPlan(p: Record<string, unknown>): DeviceJob['loadPlan'] {
  const placement = typeof p.placement === 'string' && /^(gpu|partial_gpu|cpu|unified)$/.test(p.placement) ? p.placement : undefined;
  return {
    ctx: finiteOrUndef(p.ctx, 10_000_000), placement,
    totalGB: finiteOrUndef(p.totalGB, 10_000), ramBudgetGB: finiteOrUndef(p.ramBudgetGB, 10_000),
    vramBudgetGB: finiteOrUndef(p.vramBudgetGB, 10_000), headroomPct: finiteOrUndef(p.headroomPct, 100),
  };
}

/** Phase 3: remember what happened so future recommendations use measurements, not estimates. */
function recordJobObservation(job: DeviceJob, profile: DeviceProfile | undefined) {
  try {
    const s = job.summary;
    const ok = job.status === 'done' && (s?.completed ?? 0) > 0;
    recordObservation({
      at: Date.now(),
      userId: job.userId,
      deviceId: job.deviceId,
      deviceClass: profile ? deviceClass(profile) : 'unknown',
      artifactKey: job.artifact!.key,
      modelName: job.artifact!.modelName,
      quant: job.artifact!.quant,
      outcome: ok ? 'ok' : job.status === 'done' ? 'error' : classifyFailure(job.error),
      reason: ok ? undefined : job.error,
      tps: s?.avgTokensPerSec || undefined,
      ttftMs: (() => { const t = job.results.map(r => r.timeToFirstTokenMs).filter((x): x is number => typeof x === 'number'); return t.length ? t.sort((a, b) => a - b)[Math.floor((t.length - 1) / 2)] : undefined; })(),
      p50LatencyMs: s?.p50LatencyMs || undefined,
      peakTemp: s?.maxTemperature || undefined,
      throttleRatio: s?.throttleRatio,
      passRate: s && s.passed !== undefined ? s.passed / Math.max(1, (s.passed ?? 0) + (s.failed ?? 0)) : undefined,
      ctx: job.loadPlan?.ctx,
      placement: job.loadPlan?.placement,
      runtimeBuild: profile?.runtime?.build,
      jobId: job.id,
    });
  } catch (e) {
    console.error('[observed] could not record observation:', e instanceof Error ? e.message : e);
  }
}

// POST endpoint for devices to send metrics/status updates
export async function POST(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const { deviceId, type, data } = body;

  if (!deviceId || !type) {
    return NextResponse.json(
      { error: 'Missing deviceId or type' },
      { status: 400 }
    );
  }

  const deviceRegistry = (globalThis as Record<string, unknown>).__nexus_devices as Map<string, DeviceRegistration> | undefined;

  if (!deviceRegistry || !deviceRegistry.has(deviceId)) {
    return NextResponse.json(
      { error: 'Device not registered' },
      { status: 404 }
    );
  }

  const device = deviceRegistry.get(deviceId)!;

  // Verify device belongs to user
  if (device.userId !== user.userId) {
    return NextResponse.json({ error: 'Device not found' }, { status: 404 });
  }

  device.lastSeen = Date.now();
  // Any message from a device means it is reachable (an explicit status_change below may say otherwise).
  if (type !== 'status_change') device.status = 'online';
  markDevicesDirty();

  // Check offline status for all devices
  checkDeviceOfflineStatus(deviceRegistry);

  if (type === 'metrics_update' && data) {
    // A device that keeps posting is online even when its push stream is blocked (quick tunnels hold
    // event streams back); jobs reach it through the reply below.
    device.status = 'online'; device.lastSeen = Date.now();
    if (device.profile) device.profile = applyLiveValues(device.profile, data as Record<string, unknown>);
    device.metrics = {
      cpuUsage: data.cpuUsage ?? 0,
      memoryUsage: data.memoryUsage ?? 0,
      temperature: data.temperature ?? 0,
      batteryLevel: data.batteryLevel ?? 0,
      tokensPerSec: data.tokensPerSec,
      activeModel: data.activeModel,
      totalInferences: data.totalInferences,
      totalTokens: data.totalTokens,
      engineType: data.engineType,
    };

    // Store metrics in per-device history
    const metricPoint: MetricPoint = {
      timestamp: Date.now(),
      deploymentId: deviceId,
      tokensPerSec: data.tokensPerSec ?? 0,
      latencyMs: data.latencyMs ?? 0,
      cpuUsage: data.cpuUsage ?? 0,
      memoryUsage: data.memoryUsage ?? 0,
      gpuUsage: data.gpuUsage ?? 0,
      gpuTemp: data.temperature ?? 0,
      powerDraw: data.powerDraw ?? 0,
      requestsPerMin: data.requestsPerMin ?? 0,
    };
    addDeviceMetrics(deviceId, metricPoint);

    // Check thresholds and push alert via SSE if needed
    const alerts = checkThresholds(metricPoint, DEFAULT_THRESHOLDS, deviceId);
    if (alerts.length > 0) {
      const sendFn = deviceSSE.get(deviceId);
      if (sendFn) {
        for (const alert of alerts) {
          sendFn('alert', alert);
        }
      }
    }

    // Re-deliver jobs the device never acknowledged (SSE can silently drop through proxies).
    return NextResponse.json({ ok: true, alerts, jobs: unackedJobPayloads(deviceId), update: updateFor(device.profile?.os, device.profile?.appVersion) });
  } else if (type === 'inference_metrics' && data) {
    // Per-inference metrics from ChatActivity after each completion
    if (!device.inferenceHistory) {
      device.inferenceHistory = [];
    }
    device.inferenceHistory.push({
      timestamp: data.timestamp ?? Date.now(),
      tokensPerSec: data.tokensPerSec ?? 0,
      tokenCount: data.tokenCount ?? 0,
      elapsed: data.elapsed ?? 0,
      memoryUsage: data.memoryUsage ?? 0,
      cpuUsage: data.cpuUsage ?? 0,
      model: data.activeModel ?? '',
      engineType: data.engineType ?? 'unknown',
      inferenceMode: data.inferenceMode ?? 'unknown',
    });
    // Keep last 50 inference records per device
    if (device.inferenceHistory.length > 50) {
      device.inferenceHistory = device.inferenceHistory.slice(-50);
    }

    // Update device metrics with latest inference data
    device.metrics = {
      ...device.metrics,
      cpuUsage: data.cpuUsage ?? device.metrics?.cpuUsage ?? 0,
      memoryUsage: data.memoryUsage ?? device.metrics?.memoryUsage ?? 0,
      temperature: device.metrics?.temperature ?? 0,
      batteryLevel: data.batteryLevel ?? device.metrics?.batteryLevel ?? 0,
      tokensPerSec: data.tokensPerSec,
      activeModel: data.activeModel,
      engineType: data.engineType,
    };

    // Also store as a MetricPoint for the telemetry system
    const metricPoint: MetricPoint = {
      timestamp: Date.now(),
      deploymentId: deviceId,
      tokensPerSec: data.tokensPerSec ?? 0,
      latencyMs: (data.elapsed ?? 0) * 1000,
      cpuUsage: data.cpuUsage ?? 0,
      memoryUsage: data.memoryUsage ?? 0,
      gpuUsage: 0,
      gpuTemp: 0,
      powerDraw: 0,
      requestsPerMin: 0,
    };
    addDeviceMetrics(deviceId, metricPoint);

    return NextResponse.json({ ok: true });
  } else if (type === 'status_change' && data?.status) {
    device.status = data.status;
  } else if (type === 'job_status' && data?.jobId) {
    const job = getJob(String(data.jobId));
    if (!job || job.deviceId !== deviceId || job.userId !== user.userId) {
      return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    }
    if (job.status === 'cancelled') return NextResponse.json({ ok: true, cancelled: true });
    const st = String(data.status);
    if (data.loadPlan && typeof data.loadPlan === 'object') job.loadPlan = sanitizeLoadPlan(data.loadPlan as Record<string, unknown>);
    if (data.progress && typeof data.progress === 'object') {
      const pr = data.progress as Record<string, unknown>;
      job.progress = {
        phase: String(pr.phase ?? '').slice(0, 40),
        pct: typeof pr.pct === 'number' && Number.isFinite(pr.pct) ? Math.max(0, Math.min(100, Math.round(pr.pct))) : undefined,
        note: typeof pr.note === 'string' ? pr.note.slice(0, 160) : undefined,
        at: Date.now(),
      };
      if (job.status === 'queued' || job.status === 'dispatched') job.status = 'dispatched';
    }
    if (st === 'running') {
      job.status = 'running';
      job.startedAt = job.startedAt ?? Date.now();
    } else if (st === 'done' || st === 'failed') {
      const firstFinish = job.status !== 'done' && job.status !== 'failed';
      job.status = st;
      job.finishedAt = Date.now();
      if (data.error) job.error = String(data.error).slice(0, 500);
      job.summary = summarize(job);
      if (firstFinish && job.artifact) recordJobObservation(job, device.profile);
    }
    return NextResponse.json({ ok: true });
  } else if (type === 'job_item' && data?.jobId && data?.result) {
    const job = getJob(String(data.jobId));
    if (!job || job.deviceId !== deviceId || job.userId !== user.userId) {
      return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    }
    if (job.status === 'cancelled') return NextResponse.json({ ok: true, cancelled: true });
    if (job.results.length >= job.items.length) {
      return NextResponse.json({ error: 'Too many results' }, { status: 400 });
    }
    const r = sanitizeResult(data.result as Record<string, unknown>);
    job.results.push(r);
    job.status = 'running';
    job.summary = summarize(job);

    // Feed the normal telemetry so charts/alerts include job runs
    if (!device.inferenceHistory) device.inferenceHistory = [];
    device.inferenceHistory.push({
      timestamp: r.finishedAt,
      tokensPerSec: r.tokensPerSec,
      tokenCount: r.completionTokens,
      elapsed: r.latencyMs / 1000,
      memoryUsage: r.memoryUsage,
      cpuUsage: r.cpuUsage,
      model: job.model ?? device.metrics?.activeModel ?? '',
      engineType: device.metrics?.engineType ?? 'unknown',
      inferenceMode: `remote-${job.kind}`,
    });
    if (device.inferenceHistory.length > 50) device.inferenceHistory = device.inferenceHistory.slice(-50);

    const point: MetricPoint = {
      timestamp: r.finishedAt,
      deploymentId: deviceId,
      tokensPerSec: r.tokensPerSec,
      latencyMs: r.latencyMs,
      cpuUsage: r.cpuUsage,
      memoryUsage: r.memoryUsage,
      gpuUsage: 0,
      gpuTemp: Math.max(r.temperature, r.gpuTemp ?? 0),
      powerDraw: r.powerDraw ?? 0,
      requestsPerMin: 0,
    };
    addDeviceMetrics(deviceId, point);
    const alerts = checkThresholds(point, DEFAULT_THRESHOLDS, deviceId);
    return NextResponse.json({ ok: true, alerts });
  }

  return NextResponse.json({ ok: true });
}
