/**
 * Run ledger: one JSON record per agent-v2 run, with the full event trace.
 * Written to a directory (default: data/agent-runs). Tests inject a temp directory.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export interface RunRecord {
  id: string;
  kind: 'chat' | 'recommend';
  startedAt: string;
  finishedAt: string;
  input: unknown;
  result: unknown;
  events: unknown[];
}

export function defaultDir(): string {
  return process.env.AGENT_RUNS_DIR || path.join(process.cwd(), 'data', 'agent-runs');
}

export function newRunId(): string {
  return 'run_' + crypto.randomBytes(6).toString('hex');
}

export function saveRun(record: Omit<RunRecord, 'id' | 'finishedAt'> & { id?: string }, dir: string = defaultDir()): RunRecord {
  const full: RunRecord = { ...record, id: record.id ?? newRunId(), finishedAt: new Date().toISOString() };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${full.id}.json`), JSON.stringify(full, null, 2));
  return full;
}

export function loadRun(id: string, dir: string = defaultDir()): RunRecord | null {
  if (!/^run_[0-9a-f]{12}$/.test(id)) return null; // no path traversal through the id
  const file = path.join(dir, `${id}.json`);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as RunRecord;
}
