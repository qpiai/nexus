/**
 * @jest-environment node
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { validateArgs, JsonSchema } from '@/lib/agent-v2/schema';
import { verifyProposal, feasibleAlternatives, quantKeyFor } from '@/lib/agent-v2/verify';
import { recommend, acceptFirst, parseProposalText, Proposer } from '@/lib/agent-v2/recommend';
import { decide, newTurnState, recordOutcome, AUTO_MUTATION_CAP } from '@/lib/agent-v2/policy';
import { saveRun, loadRun } from '@/lib/agent-v2/ledger';
import { DeviceInput } from '@/lib/types';

const phone8: DeviceInput = { deviceName: 'laptop', ramGB: 8, gpuInfo: '', storageGB: 256, deviceType: 'laptop', cpuCores: 8 };
const tiny4: DeviceInput = { deviceName: 'pi', ramGB: 4, gpuInfo: '', storageGB: 32, deviceType: 'edge', cpuCores: 4 };

describe('schema validator', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: { model: { type: 'string' }, bits: { type: 'integer', enum: [2, 3, 4, 5, 8, 16] } },
    required: ['model', 'bits'],
    additionalProperties: false,
  };

  it('accepts valid arguments', () => {
    expect(validateArgs(schema, { model: 'x', bits: 4 }).ok).toBe(true);
  });
  it('rejects missing, extra and wrong-typed arguments', () => {
    expect(validateArgs(schema, { model: 'x' }).ok).toBe(false);
    expect(validateArgs(schema, { model: 'x', bits: 4, evil: true }).ok).toBe(false);
    expect(validateArgs(schema, { model: 'x', bits: '4' }).ok).toBe(false);
    expect(validateArgs(schema, { model: 'x', bits: 4.5 }).ok).toBe(false);
    expect(validateArgs(schema, { model: 'x', bits: 7 }).ok).toBe(false);
    expect(validateArgs(schema, 'not an object').ok).toBe(false);
  });
});

describe('verifyProposal (mirrors the scorer memory rules)', () => {
  it('accepts a deployable GGUF proposal', () => {
    const v = verifyProposal(phone8, { model: 'SmolLM2 1.7B', method: 'GGUF', bits: 4 });
    expect(v.valid).toBe(true);
    expect(v.quantKey).toBe('Q4_K_M');
  });
  it('rejects a hallucinated model name', () => {
    const v = verifyProposal(phone8, { model: 'SmolLM9 99B', method: 'GGUF', bits: 4 });
    expect(v.valid).toBe(false);
    expect(v.violations[0].code).toBe('unknown_model');
  });
  it('rejects a method the model does not ship in', () => {
    const v = verifyProposal(phone8, { model: 'Qwen 3 0.6B', method: 'AWQ', bits: 4 });
    expect(v.violations.map(x => x.code)).toContain('method_not_supported');
  });
  it('rejects a bit width the method does not allow', () => {
    const v = verifyProposal(phone8, { model: 'SmolLM2 1.7B', method: 'GGUF', bits: 7 });
    expect(v.violations.map(x => x.code)).toContain('invalid_bits');
  });
  it('rejects a model that does not fit in usable RAM', () => {
    const v = verifyProposal(tiny4, { model: 'Qwen 3 8B', method: 'GGUF', bits: 16 });
    expect(v.violations.map(x => x.code)).toContain('does_not_fit');
  });
  it('flags MLX widths the scorer has no memory model for', () => {
    const v = verifyProposal(phone8, { model: 'SmolLM2 1.7B', method: 'MLX', bits: 2 });
    expect(v.violations.map(x => x.code)).toContain('no_memory_model');
  });
  it('matches BitNet case-insensitively (catalog says BitNet, METHOD_BITS says BITNET)', () => {
    expect(quantKeyFor('BitNet', 1)).toBe('BitNet-1bit');
    const v = verifyProposal(phone8, { model: 'SmolLM2 135M', method: 'BitNet', bits: 1 });
    expect(v.violations.find(x => x.code === 'invalid_bits')).toBeUndefined();
  });
});

describe('recommend feedback loop', () => {
  it('repairs an invalid first proposal using feedback and verifies the second', async () => {
    const seen: (string | null)[] = [];
    const proposer: Proposer = async ({ feedback }) => {
      seen.push(feedback);
      return feedback === null
        ? { model: 'SmolLM9 99B', method: 'GGUF', bits: 4 }
        : { model: 'SmolLM2 1.7B', method: 'GGUF', bits: 4 };
    };
    const rec = await recommend(phone8, proposer);
    expect(rec.status).toBe('verified');
    expect(rec.rounds).toBe(2);
    expect(seen[1]).toContain('not in the model catalog');
    expect(seen[1]).toContain('Choose one of these verified, feasible alternatives');
    expect(rec.line).toBe('RECOMMENDATION: 4-bit GGUF SmolLM2 1.7B');
  });

  it('falls back to the scorer top feasible pick, labelled as fallback, when nothing verifies', async () => {
    const proposer: Proposer = async () => ({ model: 'nope', method: 'GGUF', bits: 4 });
    const rec = await recommend(phone8, proposer, { maxRounds: 2 });
    expect(rec.status).toBe('fallback');
    expect(rec.final).toEqual(feasibleAlternatives(phone8, 1)[0]);
    expect(verifyProposal(phone8, rec.final!).valid).toBe(true);
    expect(rec.line).toContain('deterministic fallback');
  });

  it('records an unparseable reply and keeps going', async () => {
    let n = 0;
    const proposer: Proposer = async () => (++n === 1 ? null : { model: 'Qwen 3 0.6B', method: 'GGUF', bits: 8 });
    const rec = await recommend(phone8, proposer);
    expect(rec.history[0].violations[0].code).toBe('unparseable');
    expect(rec.status).toBe('verified');
  });

  it('treats a thrown proposer error as a failed round, not a crash', async () => {
    let n = 0;
    const proposer: Proposer = async () => { if (++n === 1) throw new Error('timeout'); return { model: 'Qwen 3 0.6B', method: 'GGUF', bits: 8 }; };
    const rec = await recommend(phone8, proposer);
    expect(rec.history[0].error).toBe('timeout');
    expect(rec.status).toBe('verified');
  });

  it('baseline acceptFirst never labels its answer verified', async () => {
    const rec = await acceptFirst(phone8, async () => ({ model: 'nope', method: 'GGUF', bits: 4 }));
    expect(rec.status).toBe('unverified');
  });
});

describe('policy gate', () => {
  const read = { name: 'list_models', risk: 'read' as const };
  const mutate = { name: 'stop_quantize', risk: 'mutate' as const };
  const long = { name: 'quantize_start', risk: 'long_running' as const };

  it('runs read and local tools freely', () => {
    expect(decide(read, 'ask', newTurnState()).action).toBe('run');
  });
  it('asks for mutations in ask mode and runs them in auto mode up to the cap', () => {
    const s = newTurnState();
    expect(decide(mutate, 'ask', s).action).toBe('ask');
    expect(decide(mutate, 'auto', s).action).toBe('run');
    for (let i = 0; i < AUTO_MUTATION_CAP; i++) recordOutcome(mutate, s, 'ran');
    expect(decide(mutate, 'auto', s).action).toBe('deny');
  });
  it('always asks for long-running compute, even in auto mode', () => {
    expect(decide(long, 'auto', newTurnState()).action).toBe('ask');
  });
  it('denies a tool the user declined twice in the turn', () => {
    const s = newTurnState();
    recordOutcome(long, s, 'declined');
    recordOutcome(long, s, 'declined');
    expect(decide(long, 'ask', s).action).toBe('deny');
  });
});

describe('parseProposalText', () => {
  it('parses bare and fenced JSON', () => {
    expect(parseProposalText('{"model":"Qwen 3 0.6B","method":"GGUF","bits":8}')).toEqual({ model: 'Qwen 3 0.6B', method: 'GGUF', bits: 8 });
    expect(parseProposalText('```json\n{"model":"Qwen 3 0.6B","method":"GGUF","bits":8}\n```')?.bits).toBe(8);
  });
  it('returns null for prose or wrong types', () => {
    expect(parseProposalText('I recommend Qwen')).toBeNull();
    expect(parseProposalText('{"model":"x","method":"GGUF","bits":"8"}')).toBeNull();
  });
});

describe('run ledger', () => {
  it('round-trips a run and refuses path-like ids', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
    const rec = saveRun({ kind: 'recommend', startedAt: new Date().toISOString(), input: {}, result: { ok: 1 }, events: [] }, dir);
    expect(loadRun(rec.id, dir)?.result).toEqual({ ok: 1 });
    expect(loadRun('../../etc/passwd', dir)).toBeNull();
  });
});
