/** What the API gateway serves: model ids -> backends. */
import fs from 'fs';
import path from 'path';

export interface GatewayModel { id: string; kind: 'server'; file: string; path: string; sizeBytes: number; created: number }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function scan(dir: string, out: GatewayModel[]) {
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.gguf') || e.name.startsWith('_') || /mmproj/i.test(e.name)) continue;
    const full = path.join(dir, e.name); const st = fs.statSync(full);
    const id = e.name.replace(/\.gguf$/i, '');
    if (!out.some((m) => m.id === id)) out.push({ id, kind: 'server', file: e.name, path: full, sizeBytes: st.size, created: Math.floor(st.mtimeMs / 1000) });
  }
}

/** Models a user may call: their own folder first, then the shared root folder. */
export function listGatewayModels(userId: string, root = path.resolve(process.cwd(), 'output')): GatewayModel[] {
  const out: GatewayModel[] = [];
  if (UUID.test(userId)) scan(path.join(root, userId), out);
  scan(root, out);
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export function resolveGatewayModel(id: string, userId: string, root?: string): GatewayModel | null {
  return listGatewayModels(userId, root).find((m) => m.id === id) ?? null;
}
