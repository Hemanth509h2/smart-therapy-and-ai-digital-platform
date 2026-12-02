import { Router, type Request } from 'express';
import { prisma, appDb } from '@/lib/core/db';
import { requireAuth } from '@/lib/http/apiAuth';
import { logError } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';
import { clientIp, hitShared } from '@/lib/http/rateLimit';
import { deliver, notify } from '@/lib/email/notify';
import { loginAlertEmail } from '@/lib/email/templates';
import { needsOtp, signInOf } from '@/lib/auth/loginOtp';

export const router = Router();

// ---- /api/auth/login-alert ---------------------------------------------------

// POST /api/auth/login-alert — emails "New sign-in to your STAAD account" to the
// signed-in user. Sign-in happens in the browser (Firebase), so the website
// calls this right after a sign-in. To keep it from being used to flood
// anyone's inbox:
//   - it only emails the caller's own account address;
//   - the ID token must come from a sign-in in the last FRESH_SECONDS
//     (`auth_time`), so a token from an old session can't trigger it;
//   - each sign-in (uid + auth_time) sends at most one email, and each account
//     at most MAX_PER_HOUR an hour.
// Accounts that haven't finished sign-up (no User row yet) get the welcome
// email instead. It always answers 204: the caller never waits on it or learns
// whether an email went out.

const FRESH_SECONDS = 10 * 60;
const MAX_PER_HOUR = 10;

router.post('/auth/login-alert', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);

    const authTime = Number(auth.decoded?.auth_time);
    const fresh = Number.isFinite(authTime) && Date.now() / 1000 - authTime <= FRESH_SECONDS;
    if (!fresh) return res.status(204).end();
    // Email-and-password sign-ins were already told by the sign-in code email
    // (routes/login-otp.ts); don't send a second one.
    if (needsOtp(signInOf(auth.uid, auth.decoded))) return res.status(204).end();

    const once = await hitShared({ name: 'login-alert-once', limit: 1, windowMs: 60 * 60 * 1000 }, `${auth.uid}:${authTime}`);
    if (once.limited) return res.status(204).end();
    const hourly = await hitShared({ name: 'login-alert', limit: MAX_PER_HOUR, windowMs: 60 * 60 * 1000 }, auth.uid);
    if (hourly.limited) return res.status(204).end();

    const user = await prisma.user.findUnique({ where: { id: auth.uid }, select: { email: true, role: true } });
    if (!user || user.role === 'CLIENT') return res.status(204).end();

    const profile =
      user.role === 'ADMIN'
        ? await appDb.profileAdmin.findUnique({ where: { userId: auth.uid }, select: { firstName: true } })
        : await appDb.profileTherapist.findUnique({ where: { userId: auth.uid }, select: { firstName: true } });

    await deliver(
      notify('account', user.email || auth.email, loginAlertEmail({
        firstName: profile?.firstName,
        at: new Date(authTime * 1000),
        method: signInMethod(auth.decoded?.firebase?.sign_in_provider),
        device: describeDevice(req.get('user-agent')),
        location: approximateLocation(req),
        ip: clientIp(req) === 'unknown' ? null : clientIp(req),
      }))
    );
    return res.status(204).end();
  } catch (error) {
    // Never fail the sign-in over an alert email.
    logError('Login alert', error);
    return res.status(204).end();
  }
}));

function signInMethod(provider: unknown): string {
  switch (provider) {
    case 'google.com':
      return 'Google';
    case 'password':
      return 'Email and password';
    default:
      return typeof provider === 'string' && provider ? provider : 'Unknown';
  }
}

/** "Chrome on Windows" from a User-Agent; good enough for a security email. */
export function describeDevice(ua: string | undefined): string {
  if (!ua) return 'Unknown device';
  const browser =
    /Edg(A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
    : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : 'a browser';
  const os =
    /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Linux/.test(ua) ? 'Linux'
    : null;
  return os ? `${browser} on ${os}` : browser;
}

/** City, region, country from Vercel's geo headers; null elsewhere (local, Docker). */
function approximateLocation(req: Request): string | null {
  const read = (name: string) => {
    const v = req.get(name);
    if (!v) return null;
    try {
      return decodeURIComponent(v).trim() || null;
    } catch {
      return v.trim() || null;
    }
  };
  const parts = [read('x-vercel-ip-city'), read('x-vercel-ip-country-region'), read('x-vercel-ip-country')].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}
