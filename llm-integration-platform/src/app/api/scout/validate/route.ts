import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { getOwnedDevice } from '@/lib/device-registry';
import { startValidation, validationStatus } from '@/lib/scout/validate';
import { normalizeTaskProfile } from '@/lib/task-profile';
import { isValidRepoId } from '@/lib/scout/config';

export const dynamic = 'force-dynamic';

/**
 * POST { deviceId, repo?, file?, modelFile?, modelName?, task?, soak? } — validate a model on one of
 * your devices (fetches it to the server first if needed). GET ?id= — progress and results.
 */
export async function POST(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (user.type === 'device') return NextResponse.json({ error: 'Device tokens cannot start validations' }, { status: 403 });
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }); }
  if (!getOwnedDevice(body.deviceId, user.userId)) return NextResponse.json({ error: 'Device not found' }, { status: 404 });
  const repo = typeof body.repo === 'string' && body.repo ? body.repo : undefined;
  if (repo && !isValidRepoId(repo)) return NextResponse.json({ error: 'Invalid repository id' }, { status: 400 });
  const str = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 300) : undefined);
  try {
    const v = await startValidation({
      userId: user.userId,
      deviceId: String(body.deviceId),
      repo,
      file: str(body.file),
      modelFile: str(body.modelFile),
      modelName: str(body.modelName),
      types: normalizeTaskProfile(body.task)?.types,
      soak: Number(body.soak ?? 0) || 0,
    });
    return NextResponse.json(validationStatus(v.id, user.userId));
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const s = validationStatus(new URL(req.url).searchParams.get('id') ?? '', user.userId);
  return s ? NextResponse.json(s) : NextResponse.json({ error: 'Not found' }, { status: 404 });
}
