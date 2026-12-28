import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/llm/admin-auth';
import { getAdminState, applyConfigPatch, type ConfigPatch } from '@/lib/llm/registry';
import { getLLMStatus, resetLLMHealth } from '@/lib/engines/llm';

export const dynamic = 'force-dynamic';

function status() {
  try { return getLLMStatus(); } catch { return []; }
}

/** GET — providers, chain and health. API keys are never returned (only a 4-character hint). */
export async function GET(req: NextRequest) {
  if (!(await requireAdmin(req))) return NextResponse.json({ error: 'Admin only' }, { status: 403 });
  return NextResponse.json({ ...getAdminState(), status: status() });
}

/** PUT — change the chain or providers. Takes effect on the next LLM call; no restart. */
export async function PUT(req: NextRequest) {
  const admin = await requireAdmin(req);
  if (!admin) return NextResponse.json({ error: 'Admin only' }, { status: 403 });
  let body: ConfigPatch;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  try {
    const state = applyConfigPatch(body, admin.email || admin.userId);
    resetLLMHealth(); // a changed config deserves a fresh start
    return NextResponse.json({ ...state, status: status() });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
