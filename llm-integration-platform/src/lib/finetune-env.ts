import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';

/** Which Python (and library folders) the fine-tuning script runs with. Shared by the run route and the engine check. */
export function finetunePython(): { pythonBin: string; pythonPath: string; venvDir: string } {
  const venvDir = path.join(process.cwd(), 'venvs', 'finetune');
  const pythonPath = ['python3.10', 'python3.11', 'python3.12']
    .map((v) => path.join(venvDir, 'lib', v, 'site-packages'))
    .concat(process.env.PYTHONPATH ? [process.env.PYTHONPATH] : [])
    .filter((p) => fs.existsSync(p))
    .join(':');
  let pythonBin = 'python3';
  for (const cand of [path.join(venvDir, 'bin', 'python3'), path.join(venvDir, 'bin', 'python')]) {
    try { fs.realpathSync(cand); pythonBin = cand; break; } catch { /* try next */ }
  }
  return { pythonBin, pythonPath, venvDir };
}

export interface EngineStatus {
  ready: boolean;
  /** 'unsloth' (fastest), 'builtin' (Transformers + PEFT) or null when nothing can train. */
  engine: 'unsloth' | 'builtin' | null;
  gpu: boolean;
  gpuName?: string;
  missing: string[];
  /** One plain sentence for the UI. */
  message: string;
  checkedAt: number;
}

const PROBE = `
import importlib.util as u, json
mods = ['torch','transformers','peft','datasets','unsloth','bitsandbytes']
have = {m: u.find_spec(m) is not None for m in mods}
gpu = False; name = ''
if have['torch']:
    try:
        import torch
        gpu = bool(torch.cuda.is_available())
        name = torch.cuda.get_device_name(0) if gpu else ''
    except Exception:
        pass
print(json.dumps({'have': have, 'gpu': gpu, 'name': name}))
`;

let cache: EngineStatus | null = null;

export function summarizeEngine(have: Record<string, boolean>, gpu: boolean, gpuName = ''): EngineStatus {
  const base = ['torch', 'transformers', 'peft', 'datasets'];
  const missing = base.filter((m) => !have[m]);
  const engine: EngineStatus['engine'] = have.unsloth && missing.length === 0 ? 'unsloth' : missing.length === 0 ? 'builtin' : null;
  let message: string;
  if (!engine) message = `Training libraries are missing (${missing.join(', ')}). Run: pip install torch transformers peft datasets`;
  else if (!gpu) message = 'No graphics card found — training will run on the CPU, which is slow. Small models only.';
  else message = engine === 'unsloth' ? 'Ready — fast training engine and GPU found.' : 'Ready — GPU found. Using the built-in trainer.';
  return { ready: !!engine, engine, gpu, gpuName, missing, message, checkedAt: Date.now() };
}

export async function checkEngine(force = false): Promise<EngineStatus> {
  if (!force && cache && Date.now() - cache.checkedAt < 5 * 60_000) return cache;
  const { pythonBin, pythonPath } = finetunePython();
  const out = await new Promise<string>((resolve) => {
    let buf = '';
    const p = spawn(pythonBin, ['-c', PROBE], { env: { ...process.env, PYTHONPATH: pythonPath } });
    const t = setTimeout(() => p.kill(), 30_000);
    p.stdout.on('data', (d) => { buf += d.toString(); });
    p.on('close', () => { clearTimeout(t); resolve(buf); });
    p.on('error', () => { clearTimeout(t); resolve(''); });
  });
  try {
    const j = JSON.parse(out.trim().split('\n').pop() || '{}');
    cache = summarizeEngine(j.have || {}, !!j.gpu, j.name || '');
  } catch {
    cache = { ready: false, engine: null, gpu: false, missing: ['python'], message: 'Python could not be started on the server.', checkedAt: Date.now() };
  }
  return cache;
}
