/**
 * Least privilege for device tokens (issued to the phone/desktop apps at pairing). A stolen device
 * token must not act as the owner's full web session, so it only reaches the device API and what the
 * apps use for server-side chat/model download. (Revocation is checked inside these routes; the edge
 * middleware cannot read the deny-list.)
 */
const DEVICE_ALLOWED = ['/api/mobile', '/api/chat', '/api/quantization/download', '/api/auth/me', '/api/telemetry/report', '/api/releases'];
// Device-API routes that only the signed-in owner (not the device itself) may use.
const DEVICE_DENIED = ['/api/mobile/jobs', '/api/mobile/upload', '/api/mobile/qr', '/api/mobile/revoke'];
const under = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(prefix + '/');
export function deviceMayAccess(pathname: string): boolean {
  return DEVICE_ALLOWED.some((p) => under(pathname, p)) && !DEVICE_DENIED.some((p) => under(pathname, p));
}
