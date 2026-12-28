/**
 * Tool policy gate, enforced in code (not in the prompt).
 *
 *  read, local      run freely
 *  mutate           ask in 'ask' mode; in 'auto' mode, at most AUTO_MUTATION_CAP per turn
 *  long_running     always ask, in either mode (compute is never started silently)
 *
 * A tool the user declined twice in one turn is denied for the rest of that turn.
 */

import { Risk, ToolSpec } from './registry';

export type ApprovalMode = 'ask' | 'auto';
export const AUTO_MUTATION_CAP = 2;
export const DECLINE_LIMIT = 2;

export interface TurnState {
  mutationsRun: number;
  declined: Record<string, number>;
}

export function newTurnState(): TurnState {
  return { mutationsRun: 0, declined: {} };
}

export type Decision =
  | { action: 'run'; reason: string }
  | { action: 'ask'; reason: string }
  | { action: 'deny'; reason: string };

export function decide(spec: Pick<ToolSpec, 'name' | 'risk'>, mode: ApprovalMode, state: TurnState): Decision {
  if ((state.declined[spec.name] ?? 0) >= DECLINE_LIMIT) {
    return { action: 'deny', reason: `The user declined ${spec.name} ${DECLINE_LIMIT} times this turn. Do not retry it; ask what they want instead.` };
  }
  const risk: Risk = spec.risk;
  if (risk === 'read' || risk === 'local') return { action: 'run', reason: 'read-only or local' };
  if (risk === 'long_running') return { action: 'ask', reason: 'starts long-running compute' };
  // mutate
  if (mode === 'ask') return { action: 'ask', reason: 'changes platform state' };
  if (state.mutationsRun >= AUTO_MUTATION_CAP) {
    return { action: 'deny', reason: `Auto mode allows at most ${AUTO_MUTATION_CAP} state changes per turn.` };
  }
  return { action: 'run', reason: 'auto mode, within the per-turn cap' };
}

export function recordOutcome(spec: Pick<ToolSpec, 'name' | 'risk'>, state: TurnState, outcome: 'ran' | 'declined'): void {
  if (outcome === 'declined') {
    state.declined[spec.name] = (state.declined[spec.name] ?? 0) + 1;
  } else if (spec.risk === 'mutate' || spec.risk === 'long_running') {
    state.mutationsRun += 1;
  }
}
