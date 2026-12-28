import {
  createJob, dispatchJob, drainPendingJobs, cancelJob, getJob, listJobs,
  sanitizeResult, summarize, jobToDevicePayload,
} from '@/lib/device-jobs';

const g = globalThis as Record<string, unknown>;

function mk(items = 2, deviceId = 'dev1', userId = 'u1') {
  return createJob({
    userId, deviceId, kind: 'eval',
    items: Array.from({ length: items }, (_, i) => ({ id: `p${i}`, prompt: 'hi', expectContains: 'x' })),
    params: { maxTokens: 16, temperature: 0 },
  });
}

describe('device-jobs', () => {
  beforeEach(() => {
    (g.__nexus_device_sse as Map<string, unknown> | undefined)?.clear();
  });

  it('queues when the device is offline and drains on reconnect', () => {
    const job = mk();
    expect(dispatchJob(job)).toBe(false);
    expect(job.status).toBe('queued');
    const sent: Array<[string, unknown]> = [];
    drainPendingJobs('dev1', (e, d) => sent.push([e, d]));
    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toBe('job');
    expect(job.status).toBe('dispatched');
  });

  it('pushes immediately over SSE when connected', () => {
    const sent: string[] = [];
    g.__nexus_device_sse = new Map([['dev2', (e: string) => { sent.push(e); }]]);
    const job = mk(1, 'dev2');
    expect(dispatchJob(job)).toBe(true);
    expect(sent).toEqual(['job']);
  });

  it('device payload never leaks owner info', () => {
    const p = jobToDevicePayload(mk()) as Record<string, unknown>;
    expect(p.userId).toBeUndefined();
    expect(p.deviceId).toBeUndefined();
  });

  it('cancelled queued jobs are not delivered', () => {
    const job = mk(1, 'dev3');
    dispatchJob(job);
    cancelJob(job);
    const sent: string[] = [];
    drainPendingJobs('dev3', (e) => sent.push(e));
    expect(sent).toHaveLength(0);
    expect(job.status).toBe('cancelled');
  });

  it('lists only the owner\'s jobs', () => {
    const a = mk(1, 'devA', 'alice');
    mk(1, 'devB', 'bob');
    const mine = listJobs('alice');
    expect(mine.every((j) => j.userId === 'alice')).toBe(true);
    expect(mine.map((j) => j.id)).toContain(a.id);
    expect(getJob(a.id)).toBeDefined();
  });

  it('sanitizes hostile result values', () => {
    const r = sanitizeResult({ id: 'x'.repeat(500), output: 'o'.repeat(50000), tokensPerSec: 'NaN', latencyMs: Infinity, temperature: '71.5' });
    expect(r.id.length).toBe(100);
    expect(r.output.length).toBe(20000);
    expect(r.tokensPerSec).toBe(0);
    expect(r.latencyMs).toBe(0);
    expect(r.temperature).toBe(71.5);
  });

  it('summarizes tps, percentiles, pass rate, peak temp and throttle ratio', () => {
    const job = mk(6);
    const tpsSeq = [30, 30, 28, 20, 18, 15];
    job.results = tpsSeq.map((t, i) => sanitizeResult({
      id: `p${i}`, tokensPerSec: t, latencyMs: 1000 + i * 100, cpuUsage: 50, temperature: 60 + i * 5, passed: i % 2 === 0,
    }));
    const s = summarize(job);
    expect(s.completed).toBe(6);
    expect(s.passed).toBe(3);
    expect(s.failed).toBe(3);
    expect(s.maxTemperature).toBe(85);
    expect(s.minTokensPerSec).toBe(15);
    expect(s.throttleRatio).toBeLessThan(0.7); // (18+15)/2 ÷ (30+30)/2
    expect(s.p95LatencyMs).toBeGreaterThanOrEqual(s.p50LatencyMs);
  });
});
