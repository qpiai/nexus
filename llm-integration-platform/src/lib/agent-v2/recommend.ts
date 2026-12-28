/**
 * Propose -> verify -> feed back loop for a device recommendation.
 *
 * The proposer (usually an LLM) returns a candidate. The deterministic verifier
 * decides whether it is deployable. Violations, plus the scorer's feasible
 * alternatives, go back to the proposer as concrete feedback. After maxRounds,
 * the scorer's top feasible pick is returned and labelled "fallback" so the
 * user can tell it apart from a model-verified answer.
 */

import { DeviceInput } from '../types';
import { Proposal, Verdict, Violation, feasibleAlternatives, formatProposal, verifyProposal } from './verify';

export type Proposer = (input: { device: DeviceInput; round: number; feedback: string | null }) => Promise<Proposal | null>;

export interface RoundRecord {
  round: number;
  proposal: Proposal | null;
  violations: Violation[];
  error?: string;
}

export type Status = 'verified' | 'fallback' | 'no_feasible_model' | 'unverified';

export interface Recommendation {
  status: Status;
  final: Proposal | null;
  rounds: number;
  history: RoundRecord[];
  /** Line in the same format the v1 pipeline asks for, so existing UI parsing still works. */
  line: string;
}

export interface RecommendOptions {
  maxRounds?: number;
  alternatives?: number;
}

function renderFeedback(p: Proposal | null, verdict: Verdict | null, alternatives: Proposal[], error?: string): string {
  const lines: string[] = [];
  if (error) lines.push(`Your previous attempt failed: ${error}.`);
  else if (p === null) lines.push('Your previous answer could not be parsed. Reply with a single JSON object {"model","method","bits"}.');
  else if (verdict) {
    lines.push(`Your proposal "${formatProposal(p)}" was rejected:`);
    for (const v of verdict.violations) lines.push(`- ${v.message}`);
  }
  if (alternatives.length) {
    lines.push('Choose one of these verified, feasible alternatives:');
    for (const a of alternatives) lines.push(`- ${formatProposal(a)}`);
  }
  return lines.join('\n');
}

export async function recommend(device: DeviceInput, proposer: Proposer, opts: RecommendOptions = {}): Promise<Recommendation> {
  const maxRounds = opts.maxRounds ?? 3;
  const alternatives = feasibleAlternatives(device, opts.alternatives ?? 3);
  const history: RoundRecord[] = [];
  let feedback: string | null = null;

  for (let round = 1; round <= maxRounds; round++) {
    let proposal: Proposal | null = null;
    try {
      proposal = await proposer({ device, round, feedback });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      history.push({ round, proposal: null, violations: [], error: message });
      feedback = renderFeedback(null, null, alternatives, message);
      continue;
    }
    if (proposal === null) {
      history.push({ round, proposal: null, violations: [{ code: 'unparseable', message: 'no parseable proposal' }] });
      feedback = renderFeedback(null, null, alternatives);
      continue;
    }
    const verdict = verifyProposal(device, proposal);
    history.push({ round, proposal, violations: verdict.violations });
    if (verdict.valid) {
      return { status: 'verified', final: proposal, rounds: round, history, line: `RECOMMENDATION: ${formatProposal(proposal)}` };
    }
    feedback = renderFeedback(proposal, verdict, alternatives);
  }

  const fallback = alternatives[0] ?? null;
  if (!fallback) {
    return { status: 'no_feasible_model', final: null, rounds: maxRounds, history, line: 'RECOMMENDATION: none (no catalog model fits this device)' };
  }
  return {
    status: 'fallback',
    final: fallback,
    rounds: maxRounds,
    history,
    line: `RECOMMENDATION: ${formatProposal(fallback)} (deterministic fallback; no proposal verified)`,
  };
}

/** Baseline without the verifier or feedback: take the first proposal as-is. Used by the experiments. */
export async function acceptFirst(device: DeviceInput, proposer: Proposer): Promise<Recommendation> {
  let proposal: Proposal | null = null;
  let error: string | undefined;
  try {
    proposal = await proposer({ device, round: 1, feedback: null });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const history: RoundRecord[] = [{ round: 1, proposal, violations: [], error }];
  return {
    status: proposal ? 'unverified' : 'no_feasible_model',
    final: proposal,
    rounds: 1,
    history,
    line: proposal ? `RECOMMENDATION: ${formatProposal(proposal)}` : 'RECOMMENDATION: none',
  };
}

/** Parse a proposer reply. Accepts a bare JSON object, optionally fenced. Returns null if unusable. */
export function parseProposalText(text: string): Proposal | null {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
    if (typeof obj.model !== 'string' || typeof obj.method !== 'string' || typeof obj.bits !== 'number') return null;
    return { model: obj.model, method: obj.method, bits: obj.bits };
  } catch {
    return null;
  }
}
