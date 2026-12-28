/**
 * One recommendation engine (Phase 4): the LLM may only pick an option number from the scout's
 * safety-checked list; code verifies the pick and writes the final line.
 */
import type { ScoutResult, ScoutOption } from './scout';
import { formatOptionsForPrompt } from './scout';

export type ChooseStatus = 'verified' | 'fallback' | 'no_feasible_model';

export interface ChooseRound { round: number; raw?: string; picked?: number; error?: string }

export interface ChooseResult {
  status: ChooseStatus;
  final: ScoutOption | null;
  rounds: number;
  history: ChooseRound[];
  line: string;
}

export const CHOOSER_SYSTEM = `You pick the best model option for a device from a numbered list. Every option already passed safety checks.
Match the user's task. Prefer ready-made downloads when quality is comparable. Reply with ONLY a JSON object: {"option": <number>, "why": "<one sentence>"}`;

export function parseChoice(text: string): number | null {
  const m = /"option"\s*:\s*(\d+)/.exec(text) ?? /\boption\s*#?\s*(\d+)/i.exec(text) ?? /^\s*#?(\d+)\s*$/.exec(text);
  return m ? Number(m[1]) : null;
}

export async function chooseOption(
  scout: ScoutResult,
  ask: (system: string, prompt: string) => Promise<string>,
  taskLine: string,
  maxRounds = 3,
): Promise<ChooseResult> {
  if (!scout.options.length) {
    return { status: 'no_feasible_model', final: null, rounds: 0, history: [], line: 'RECOMMENDATION: none (no model passes the safety checks for this device)' };
  }
  const history: ChooseRound[] = [];
  let feedback = '';
  for (let round = 1; round <= maxRounds; round++) {
    let raw = '';
    try {
      raw = await ask(CHOOSER_SYSTEM, `${taskLine}\n\n${formatOptionsForPrompt(scout)}${feedback ? `\n\n${feedback}` : ''}`);
    } catch (e) {
      history.push({ round, error: e instanceof Error ? e.message : String(e) });
      continue;
    }
    const n = parseChoice(raw);
    const opt = n !== null ? scout.options.find(o => o.rank === n) : undefined;
    history.push({ round, raw: raw.slice(0, 500), picked: n ?? undefined, error: opt ? undefined : 'not a listed option' });
    if (opt) return { status: 'verified', final: opt, rounds: round, history, line: opt.line };
    feedback = `Your answer did not name a listed option. Choose one of: ${scout.options.map(o => `#${o.rank}`).join(', ')}.`;
  }
  const top = scout.options[0];
  return { status: 'fallback', final: top, rounds: maxRounds, history, line: `${top.line} (top-ranked option; no valid pick from the model)` };
}
