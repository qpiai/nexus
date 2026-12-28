import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { listObservations } from '@/lib/scout/observed';

export const dynamic = 'force-dynamic';

/** GET — your devices' measured results (newest first). */
export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  return NextResponse.json({ observations: listObservations(user.userId) });
}
