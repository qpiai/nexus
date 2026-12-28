import { createJob, dispatchJob, unackedJobPayloads, getJob } from '@/lib/device-jobs';

describe('job redelivery', () => {
  it('re-sends a dispatched job the device never acknowledged, and stops once it shows progress', () => {
    const g = globalThis as Record<string, unknown>;
    g.__nexus_device_sse = new Map([['devX', () => {}]]);
    const job = createJob({ userId: 'u', deviceId: 'devX', kind: 'prompt', items: [{ prompt: 'hi' }] } as never);
    expect(dispatchJob(job)).toBe(true);
    expect(unackedJobPayloads('devX', 15_000)).toHaveLength(0);          // just sent: give the push time
    job.dispatchedAt = Date.now() - 60_000;
    expect(unackedJobPayloads('devX', 15_000).map((p) => p.id)).toEqual([job.id]);
    job.progress = { phase: 'downloading', pct: 10, at: Date.now() };    // device is working on it
    expect(unackedJobPayloads('devX', 15_000)).toHaveLength(0);
  });
  it('a long download that keeps reporting progress does not time out', () => {
    const job = createJob({ userId: 'u', deviceId: 'devY', kind: 'prompt', items: [{ prompt: 'hi' }] } as never);
    job.status = 'dispatched'; job.dispatchedAt = Date.now() - 2 * 60 * 60 * 1000;
    job.progress = { phase: 'downloading', pct: 50, at: Date.now() };
    expect(getJob(job.id)!.status).toBe('dispatched');
  });
});
