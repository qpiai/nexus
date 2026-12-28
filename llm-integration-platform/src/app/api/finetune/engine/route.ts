import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { checkEngine } from '@/lib/finetune-env';

export const dynamic = 'force-dynamic';

/** Can this server train right now? Used by the Finetune page to explain problems before anyone presses Start. */
export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  return NextResponse.json(await checkEngine(req.nextUrl.searchParams.get('refresh') === '1'));
}
