import {
  createSSEParser, previewText, sampleIssues, datasetStats, estimateSeconds, humanDuration, removeIndexes,
  saveDraft, loadDraft, clearDraft, postJSONWithRetry,
} from '@/lib/dataset-studio';

function collect(chunks: string[]) {
  const got: Array<[string, unknown]> = [];
  const p = createSSEParser((e, d) => got.push([e, d]));
  chunks.forEach((c) => p.push(c));
  p.end();
  return got;
}

describe('SSE parser', () => {
  it('parses whole events', () => {
    expect(collect(['event: sample\ndata: {"a":1}\n\nevent: done\ndata: {}\n\n'])).toEqual([['sample', { a: 1 }], ['done', {}]]);
  });
  it('keeps event and data together when a chunk ends between them (the bug in the old reader)', () => {
    expect(collect(['event: sample\n', 'data: {"n":7}\n\n'])).toEqual([['sample', { n: 7 }]]);
    expect(collect(['event: sam', 'ple\nda', 'ta: {"n":8}\n', '\n'])).toEqual([['sample', { n: 8 }]]);
  });
  it('handles CRLF, heartbeats and a final event without a blank line', () => {
    expect(collect([': ping\r\n\r\nevent: x\r\ndata: {"k":1}\r\n\r\n'])).toEqual([['x', { k: 1 }]]);
    expect(collect(['event: complete\ndata: {"total":3}'])).toEqual([['complete', { total: 3 }]]);
  });
  it('ignores events whose data is not JSON', () => {
    expect(collect(['event: log\ndata: not json\n\n'])).toEqual([]);
  });
  it('a 25-sample stream split at every byte still yields 25 samples', () => {
    const stream = Array.from({ length: 25 }, (_, i) => `event: sample\ndata: ${JSON.stringify({ i })}\n\n`).join('');
    const got = collect(stream.split(''));
    expect(got.filter(([e]) => e === 'sample')).toHaveLength(25);
  });
});

describe('sample helpers', () => {
  const good = { instruction: 'Explain recursion', input: '', output: 'Recursion is when a function calls itself until a base case.' };
  it('previews and flags problems in plain words', () => {
    expect(previewText(good, 'alpaca')).toBe('Explain recursion');
    expect(sampleIssues(good, 'alpaca')).toEqual([]);
    expect(sampleIssues({ instruction: 'x', input: '', output: '' }, 'alpaca')).toContain('The answer is empty');
    expect(sampleIssues({ instruction: 'x', input: '', output: 'ok' }, 'alpaca')).toContain('The answer is very short');
    expect(sampleIssues({ conversations: [{ from: 'gpt', value: 'hi there friend, how are you today?' }] }, 'sharegpt')).toEqual(expect.arrayContaining(['Should start with the human']));
  });
  it('summarises a dataset', () => {
    const s = datasetStats([good, { instruction: 'a', input: '', output: '' }], 'alpaca');
    expect(s).toMatchObject({ total: 2, flagged: 1 });
    expect(s.avgWords).toBeGreaterThan(0);
  });
  it('estimates time in words', () => {
    expect(estimateSeconds(25, 'alpaca')).toBeLessThan(30);
    expect(humanDuration(15)).toBe('about 15 seconds');
    expect(humanDuration(150)).toBe('about 3 minutes');
  });
  it('moves the cursor sensibly after deleting', () => {
    expect(removeIndexes(['a', 'b', 'c', 'd'], new Set([1]), 1)).toEqual({ items: ['a', 'c', 'd'], active: 1 });
    expect(removeIndexes(['a', 'b', 'c'], new Set([2]), 2)).toEqual({ items: ['a', 'b'], active: 1 });
    expect(removeIndexes(['a', 'b', 'c'], new Set([0, 1]), 2)).toEqual({ items: ['c'], active: 0 });
    expect(removeIndexes(['a'], new Set([0]), 0)).toEqual({ items: [], active: 0 });
  });
});

describe('draft protection', () => {
  it('round-trips an unsaved dataset and clears it', () => {
    const store: Record<string, string> = {};
    const st = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } };
    expect(loadDraft(st)).toBeNull();
    saveDraft({ format: 'alpaca', name: 'x', samples: [{ instruction: 'q', input: '', output: 'a' }], at: 1 }, st);
    expect(loadDraft(st)?.samples).toHaveLength(1);
    clearDraft(st);
    expect(loadDraft(st)).toBeNull();
  });
  it('ignores a corrupt draft', () => {
    expect(loadDraft({ getItem: () => '{bad' })).toBeNull();
    expect(loadDraft({ getItem: () => JSON.stringify({ format: 'x', samples: [1] }) })).toBeNull();
  });
});

const fakeRes = (status: number) => ({ status, ok: status < 400, json: async () => ({}) }) as unknown as Response;

describe('save retry', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });
  it('retries through a restarting server and then succeeds', async () => {
    const calls: number[] = [];
    global.fetch = jest.fn(async () => { calls.push(1); return calls.length < 3 ? fakeRes(404) : fakeRes(200); }) as never;
    const res = await postJSONWithRetry('/x', {}, 3, 1);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(3);
  });
  it('does not retry a real validation error', async () => {
    global.fetch = jest.fn(async () => fakeRes(400)) as never;
    const res = await postJSONWithRetry('/x', {}, 3, 1);
    expect(res.status).toBe(400);
    expect((global.fetch as jest.Mock).mock.calls).toHaveLength(1);
  });
});
