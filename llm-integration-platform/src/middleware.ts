import { NextRequest, NextResponse } from 'next/server';
import { verifyToken, COOKIE_NAME } from '@/lib/auth';
import { deviceMayAccess } from '@/lib/device-access';

// /v1/* is the OpenAI-compatible gateway: it authenticates with Nexus API keys inside the route.
const PUBLIC_PATHS = ['/login', '/api/auth', '/v1'];

const PUBLIC_FILE_EXT = /\.(jpg|png|svg|ico|apk|AppImage|zip|gz|deb|exe|dmg|md)$/;

function isPublic(pathname: string): boolean {
  if (PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/'))) return true;
  if (PUBLIC_FILE_EXT.test(pathname)) return true;
  return false;
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (isPublic(pathname)) {
    return NextResponse.next();
  }

  // Check cookie first, then Authorization Bearer header (for mobile apps)
  let token = request.cookies.get(COOKIE_NAME)?.value;
  if (!token) {
    const authHeader = request.headers.get('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      token = authHeader.slice(7);
    }
  }
  const user = token ? await verifyToken(token) : null;

  if (!user) {
    // API routes get 401 JSON
    if (pathname.startsWith('/api/')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    // Pages redirect to login — use forwarded headers for correct URL behind tunnel
    const proto = request.headers.get('x-forwarded-proto') || 'http';
    const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || 'localhost:7777';
    const loginUrl = new URL('/login', `${proto}://${host}`);
    return NextResponse.redirect(loginUrl);
  }

  if (user.type === 'device' && !deviceMayAccess(pathname)) {
    return NextResponse.json({ error: 'Device tokens cannot access this route' }, { status: 403 });
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:jpg|png|svg|ico|apk|AppImage|zip|gz)$).*)'],
};
