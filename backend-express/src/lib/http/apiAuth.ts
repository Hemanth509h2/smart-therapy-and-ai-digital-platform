import type { Request } from 'express';
import type { UserStatus } from '@prisma/client';
import type { AdminRole } from '.prisma/app-client';
import { adminAuth } from '@/lib/core/firebaseAdmin';
import { appDb, prisma } from '@/lib/core/db';
import { background, isWorkers } from '@/lib/core/runtime';
import { can, type AdminPermission } from '@/lib/admin/adminRoles';
import { logPath, queryParams, reply } from '@/lib/http/reply';
import { markAuthenticated } from '@/lib/http/accessLog';
import { hit } from '@/lib/http/rateLimit';
import { redisClaim, redisDel, redisGet, redisKey, redisSetLater } from '@/lib/core/redis';

/**
 * Verifies the Firebase ID token sent by the client in the
 * `Authorization: Bearer <idToken>` header.
 *
 * The returned uid/email come from the VERIFIED token. Route handlers must
 * use these values and never trust uid/email sent in the query string or
 * request body — those are forgeable by any anonymous client.
 *
 * Usage inside a route handler:
 *
 *   const auth = await requireAuth(request);
 *   if (!auth.ok) return auth.response;
 *   const { uid } = auth;
 *
 * Suspended accounts (User.status = SUSPENDED) are rejected with 403.
 * Each signed-in user is also held to PER_USER_PER_MIN requests a minute.
 */
export async function requireAuth(request: Request) {
  const auth = await verifyIdentity(request);
  if (!auth.ok) return auth;
  // Recorded in the security access log once the response is sent.
  markAuthenticated(request, auth.uid);
  const throttled = userThrottle(auth.uid);
  if (throttled) return { ok: false as const, response: throttled };
  const blocked = await accountBlock(auth.uid);
  if (blocked) return { ok: false as const, response: blocked };
  return auth;
}

// Per signed-in user, all routes together. In-memory, so per server instance:
// a brake on runaway pages, scripts and stolen tokens, not a precise quota.
// Expensive routes have their own, tighter shared limits.
const PER_USER_PER_MIN = 300;
const USER_BURST = { name: 'user-burst', limit: PER_USER_PER_MIN, windowMs: 60_000 };

function userThrottle(uid: string) {
  const r = hit(USER_BURST, uid);
  if (!r.limited) return null;
  return reply(
    { error: 'Too many requests in a short time. Wait a moment and try again.', code: 'RATE_LIMITED', retryAfter: r.retryAfterSeconds },
    429,
  );
}

// Account status is checked on every authenticated request, so cache it
// briefly: per process, then in Redis (shared by all instances), then
// Postgres. Suspending calls invalidateAccountStatus(), which clears both, so
// it applies at once; an instance's own memory copy within STATUS_TTL_MS.
// If Redis can't be cleared at that moment, its copy expires within
// STATUS_TTL_MS too.
const STATUS_TTL_MS = 30_000;
const LAST_SEEN_EVERY_MS = 5 * 60_000;
const statusCache = new Map<string, { status: UserStatus | null; at: number; seenAt: number }>();
const NO_USER = '-';
const statusKey = (uid: string) => redisKey('auth-status', uid);

export async function invalidateAccountStatus(uid: string) {
  statusCache.delete(uid);
  await redisDel(statusKey(uid));
}

async function loadStatus(uid: string): Promise<UserStatus | null> {
  const cached = await redisGet(statusKey(uid));
  if (typeof cached === 'string') return cached === NO_USER ? null : (cached as UserStatus);
  const user = await prisma.user.findUnique({ where: { id: uid }, select: { status: true } });
  const status = user?.status ?? null;
  redisSetLater(statusKey(uid), status ?? NO_USER, STATUS_TTL_MS);
  return status;
}

async function accountBlock(uid: string) {
  const now = Date.now();
  let entry = statusCache.get(uid);
  if (!entry || now - entry.at > STATUS_TTL_MS) {
    try {
      entry = { status: await loadStatus(uid), at: now, seenAt: entry?.seenAt ?? 0 };
      statusCache.set(uid, entry);
    } catch (err: any) {
      // Fail open: if the DB is unreachable the route's own queries fail too.
      console.warn(`[auth] account status check failed for ${uid}: ${err?.message}`);
      return null;
    }
  }
  if (entry.status === 'SUSPENDED') {
    return reply({ error: 'This account has been suspended. Contact support to restore access.', code: 'ACCOUNT_SUSPENDED' }, 403);
  }
  if (entry.status && now - entry.seenAt > LAST_SEEN_EVERY_MS) {
    entry.seenAt = now;
    background(touchLastSeen(uid));
  }
  return null;
}

// At most one lastSeenAt write per user per LAST_SEEN_EVERY_MS across all
// instances (Redis decides who writes); per instance when Redis can't answer.
async function touchLastSeen(uid: string) {
  const first = await redisClaim(redisKey('auth-seen', uid), LAST_SEEN_EVERY_MS);
  if (first === false) return;
  await prisma.user.update({ where: { id: uid }, data: { lastSeenAt: new Date() } });
}

/**
 * DEV-ONLY bypass: when AUTH_DISABLED=true in .env, token verification is
 * skipped and identity is taken from the x-dev-uid header (sent by the
 * frontend's apiFetch). Needed when the local network blocks Node's access to
 * Google APIs.
 *
 * It would let anyone act as any user, so it is refused in production: when
 * NODE_ENV is 'production' or the app runs on Vercel or Cloudflare Workers,
 * the flag is ignored and an error is logged once.
 */
let bypassRefusalLogged = false;
export function authBypassActive(): boolean {
  if (process.env.AUTH_DISABLED !== 'true') return false;
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL || isWorkers()) {
    if (!bypassRefusalLogged) {
      bypassRefusalLogged = true;
      console.error('[auth] AUTH_DISABLED=true is ignored in production. Remove it from the environment.');
    }
    return false;
  }
  return true;
}

async function verifyIdentity(request: Request) {
  if (authBypassActive()) {
    const uid = request.get('x-dev-uid') || queryParams(request).get('uid');
    const email = request.get('x-dev-email') ?? null;
    if (!uid) {
      return {
        ok: false as const,
        response: reply({ error: 'AUTH_DISABLED: missing x-dev-uid header' }, 401),
      };
    }
    return { ok: true as const, uid, email, decoded: null };
  }

  const header = request.get('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : null;

  if (!token) {
    console.warn(`[auth] 401 ${logPath(request)} — missing Authorization: Bearer <idToken>`);
    return {
      ok: false as const,
      response: reply({ error: 'Please sign in to continue.', code: 'AUTH_REQUIRED' }, 401),
    };
  }

  // verifyIdToken fetches Google's signing certs on first use; on slow/flaky
  // networks that fetch can time out, so retry network-looking failures a
  // couple of times before rejecting. Genuinely invalid tokens fail fast.
  let lastErr: any = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const decoded = await adminAuth().verifyIdToken(token);
      return {
        ok: true as const,
        uid: decoded.uid,
        email: decoded.email ?? null,
        decoded,
      };
    } catch (err: any) {
      lastErr = err;
      const code = String(err?.errorInfo?.code || err?.code || '');
      const msg = String(err?.message || '');
      const isNetwork =
        code.includes('network') ||
        msg.includes('fetch failed') ||
        msg.includes('ETIMEDOUT') ||
        msg.includes('ECONNRESET') ||
        msg.includes('ENETUNREACH') ||
        msg.includes('EAI_AGAIN');
      if (!isNetwork) break;
      console.warn(`[auth] token verification attempt ${attempt} failed (${code || msg}); retrying…`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }

  {
    const err = lastErr;
    console.warn(`[auth] 401 ${logPath(request)} — token verification failed: ${err?.code || err?.message}`);
    return {
      ok: false as const,
      response: reply({ error: 'Your sign-in has expired. Please sign in again.', code: 'AUTH_EXPIRED' }, 401),
    };
  }
}

/**
 * requireAuth + DB role check: only users whose User row has role 'ADMIN'
 * may proceed. Use for every /api/admin/* handler, passing the permission
 * the handler needs (see lib/adminRoles.ts); omit it only for endpoints every
 * admin role may use. Admin APIs are rate limited per admin by requireAuth.
 */
export async function requireAdmin(request: Request, permission?: AdminPermission) {
  const auth = await requireAuth(request);
  if (!auth.ok) return auth;

  // Two databases, independent reads: one round trip instead of two.
  const [user, admin] = await Promise.all([
    prisma.user.findUnique({ where: { id: auth.uid }, select: { role: true } }),
    appDb.profileAdmin.findUnique({ where: { userId: auth.uid }, select: { adminRole: true } }),
  ]);
  if (user?.role !== 'ADMIN') {
    console.warn(`[auth] 403 ${logPath(request)} — uid ${auth.uid} is not an ADMIN`);
    return {
      ok: false as const,
      response: reply({ error: 'Only admins can do this.' }, 403),
    };
  }
  // Admins created before roles existed have no ProfileAdmin row: treat as
  // SUPER_ADMIN, matching the column default.
  const adminRole: AdminRole = admin?.adminRole ?? 'SUPER_ADMIN';
  if (permission && !can(adminRole, permission)) {
    return {
      ok: false as const,
      response: reply({ error: "Your admin role doesn't allow this. Ask a super admin if you need access.", code: 'ADMIN_FORBIDDEN' }, 403),
    };
  }
  return { ok: true as const, uid: auth.uid, email: auth.email, adminRole, decoded: auth.decoded };
}

export type AdminAuth = Extract<Awaited<ReturnType<typeof requireAdmin>>, { ok: true }>;

/**
 * Step-up check for destructive admin actions (removing admins, suspending
 * accounts, refunds): the admin must have signed in within `maxAgeMinutes`.
 * The frontend answers REAUTH_REQUIRED by asking for the password again.
 * Skipped under the dev AUTH_DISABLED bypass (no token to inspect).
 */
export function requireRecentLogin(auth: { decoded: any }, maxAgeMinutes = 15) {
  const authTime = Number(auth.decoded?.auth_time);
  if (!auth.decoded || !authTime) return null;
  if (Date.now() / 1000 - authTime <= maxAgeMinutes * 60) return null;
  return reply({ error: 'Please confirm your password to continue.', code: 'REAUTH_REQUIRED' }, 401);
}
