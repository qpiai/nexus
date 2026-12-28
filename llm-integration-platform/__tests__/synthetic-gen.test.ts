import {
  parseWaitMs, isRateLimitMessage, extractArray, cleanSample, dedupeKey, avoidList, describeStop, friendlyError,
} from '@/lib/synthetic-gen';

describe('rate-limit parsing (messages seen in the real logs)', () => {
  it('reads seconds, milliseconds and minutes', () => {
    expect(parseWaitMs('Please try again in 4.08s. Need more tokens?')).toBe(4080);
    expect(parseWaitMs('Please try again in 150ms.')).toBe(150);
    expect(parseWaitMs('try again in 1m2.5s')).toBe(62500);
    expect(parseWaitMs('no hint here')).toBeUndefined();
  });
  it('takes the soonest hint when several providers failed', () => {
    expect(parseWaitMs('a: try again in 23.2s | b: try again in 4.08s | c: try again in 16.2s')).toBe(4080);
  });
  it('recognises the Groq free-tier messages', () => {
    expect(isRateLimitMessage('Rate limit reached for model on tokens per minute (TPM): Limit 8000')).toBe(true);
    expect(isRateLimitMessage('Request too large ... output tokens per minute (OTPM)')).toBe(true);
    expect(isRateLimitMessage('Cannot connect to API: connect ECONNREFUSED')).toBe(false);
  });
  it('never shows account ids in the friendly message', () => {
    expect(friendlyError('weird org_01j0314dncezzr4yggw3gnv2f5 failure')).not.toMatch(/org_01/);
    expect(friendlyError('Rate limit reached')).toMatch(/rate limiting/);
  });
});

describe('unwrapping and cleaning model output', () => {
  it('accepts a bare array or a wrapped object', () => {
    expect(extractArray([1, 2])).toEqual([1, 2]);
    expect(extractArray({ samples: [1] })).toEqual([1]);
    expect(extractArray({ whatever: [1, 2] })).toEqual([1, 2]);
    expect(extractArray({ a: [1], b: [2] })).toBeNull();
    expect(extractArray('nope')).toBeNull();
  });
  it('keeps good Alpaca samples and drops empty ones', () => {
    expect(cleanSample({ instruction: ' Explain X ', input: null, output: 'Because.' }, 'alpaca')).toEqual({ instruction: 'Explain X', input: '', output: 'Because.' });
    expect(cleanSample({ instruction: '', output: 'x' }, 'alpaca')).toBeNull();
    expect(cleanSample({ instruction: 'ok ok', output: '' }, 'alpaca')).toBeNull();
  });
  it('normalises ShareGPT roles and requires a human first turn', () => {
    const ok = cleanSample({ conversations: [{ from: 'user', value: 'hi' }, { from: 'assistant', value: 'hello' }] }, 'sharegpt');
    expect(ok).toEqual({ conversations: [{ from: 'human', value: 'hi' }, { from: 'gpt', value: 'hello' }] });
    expect(cleanSample({ conversations: [{ from: 'gpt', value: 'a' }, { from: 'human', value: 'b' }] }, 'sharegpt')).toBeNull();
    expect(cleanSample({ conversations: [{ from: 'human', value: 'only one' }] }, 'sharegpt')).toBeNull();
  });
});

describe('repeats and messages', () => {
  it('treats the same question with different punctuation as a repeat', () => {
    const a = cleanSample({ instruction: 'What is a list?', output: 'x1' }, 'alpaca')!;
    const b = cleanSample({ instruction: 'what is a LIST', output: 'y2' }, 'alpaca')!;
    expect(dedupeKey(a, 'alpaca')).toBe(dedupeKey(b, 'alpaca'));
  });
  it('lists what was already made so the next batch differs', () => {
    const s = Array.from({ length: 15 }, (_, i) => ({ instruction: `Q${i}`, input: '', output: 'a' }));
    expect(avoidList(s, 'alpaca', 10)).toHaveLength(10);
    expect(avoidList(s, 'alpaca', 10)[9]).toBe('Q14');
  });
  it('explains a partial stop in plain words and keeps the count', () => {
    const m = describeStop('rate_limit', 13, 25);
    expect(m).toMatch(/13 of 25/);
    expect(m).toMatch(/kept/);
    expect(describeStop('done', 25, 25)).toBe('Generated 25 samples');
  });
});
