import type { NextRequest } from 'next/server';
import { getUserFromRequest, type TokenUser } from '../auth';
import { findUserById } from '../users';

/** Admin user (not a device token), confirmed against the user store so a demoted admin loses access at once. */
export async function requireAdmin(req: NextRequest): Promise<TokenUser | null> {
  const user = await getUserFromRequest(req);
  if (!user || user.type === 'device' || user.role !== 'admin') return null;
  const stored = findUserById(user.userId);
  return stored && stored.role === 'admin' ? user : null;
}
