import { createHash, randomInt, timingSafeEqual } from 'crypto';
import { appDb } from '@/lib/core/db';

/**
 * Email one-time codes for email-and-password sign-ins.
 *
 * Firebase checks the password in the browser and hands it an ID token at
 * once, so the second step is enforced here: requireAuth refuses every
 * request made with a token from an email-and-password sign-in
 * (`firebase.sign_in_provider === 'password'`) until that sign-in has been
 * confirmed with a code emailed to the account (routes/login-otp.ts).
 *
 * A sign-in is identified by (uid, auth_time). Refreshed ID tokens keep the
 * same auth_time, so one code covers the whole session on that device;
 * signing in again (or on another device) needs a new code. A confirmed
 * sign-in stays confirmed for LOGIN_OTP_SESSION_DAYS, then asks again.
 *
 * Google sign-ins and invite guests (custom tokens) never need a code.
 *
 * Off switch: LOGIN_OTP=off (e.g. a server without SMTP). Development servers
 * without SMTP print the code to the server log instead of emailing it.
 */

export const OTP_LENGTH = 6;
export const OTP_TTL_MS = 10 * 60 * 1000;
/** Wrong codes allowed per code before a new one must be requested. */
export const OTP_MAX_ATTEMPTS = 5;
/** Codes one sign-in may request in total; after that, sign in again. */
export const OTP_MAX_SENDS = 5;
/** Wait between two emails for the same sign-in. */
export const OTP_RESEND_MS = 30 * 1000;
export const LOGIN_OTP_SESSION_DAYS = 30;
const SESSION_MS = LOGIN_OTP_SESSION_DAYS * 24 * 60 * 60 * 1000;

export function loginOtpEnabled(env = process.env): boolean {
  const v = env.LOGIN_OTP?.trim().toLowerCase();
  return !(v === 'off' || v === 'false' || v === '0' || v === 'no');
}

/** The Firebase token facts the OTP check needs. */
export interface SignIn {
  uid: string;
  authTime: number;
  provider: string | null;
}

export function signInOf(uid: string, decoded: any): SignIn | null {
  const authTime = Number(decoded?.auth_time);
  if (!decoded || !Number.isInteger(authTime) || authTime <= 0) return null;
  const provider = decoded?.firebase?.sign_in_provider;
  return { uid, authTime, provider: typeof provider === 'string' ? provider : null };
}

/** Does this sign-in need an emailed code? Only email-and-password ones do. */
export function needsOtp(signIn: SignIn | null): signIn is SignIn {
  return loginOtpEnabled() && signIn?.provider === 'password';
}

export function newCode(): string {
  return String(randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, '0');
}

/** The stored form of a code: bound to the sign-in, so a hash can't be reused for another. */
export function hashCode(signIn: SignIn, code: string): string {
  return createHash('sha256').update(`login-otp:${signIn.uid}:${signIn.authTime}:${code}`).digest('hex');
}

export function codesMatch(stored: string, signIn: SignIn, code: string): boolean {
  const a = Buffer.from(stored, 'hex');
  const b = Buffer.from(hashCode(signIn, code), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** "a•••@example.com", to show where the code went without spelling out the address. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return email;
  return `${local.slice(0, 1)}${'•'.repeat(Math.max(1, Math.min(local.length - 1, 5)))}@${domain}`;
}

// Confirmed sign-ins, cached per instance so requireAuth doesn't query the
// database on every request. Only positive answers are cached.
const verifiedCache = new Map<string, number>(); // key → verifiedAt (ms)
const key = (s: SignIn) => `${s.uid}:${s.authTime}`;

function stillValid(verifiedAtMs: number, now = Date.now()) {
  return now - verifiedAtMs < SESSION_MS;
}

export function rememberVerified(signIn: SignIn, verifiedAt: Date) {
  if (verifiedCache.size > 50_000) verifiedCache.clear();
  verifiedCache.set(key(signIn), verifiedAt.getTime());
}

/** Has this sign-in been confirmed with a code (within LOGIN_OTP_SESSION_DAYS)? Throws if the database can't answer. */
export async function isVerified(signIn: SignIn): Promise<boolean> {
  const cached = verifiedCache.get(key(signIn));
  if (cached && stillValid(cached)) return true;
  const row = await appDb.loginOtp.findUnique({
    where: { userId_authTime: { userId: signIn.uid, authTime: signIn.authTime } },
    select: { verifiedAt: true },
  });
  if (!row?.verifiedAt || !stillValid(row.verifiedAt.getTime())) return false;
  rememberVerified(signIn, row.verifiedAt);
  return true;
}

/** Marks a sign-in confirmed (used by verify, and when a confirmed session re-enters its password). */
export async function markVerified(signIn: SignIn): Promise<void> {
  const now = new Date();
  await appDb.loginOtp.upsert({
    where: { userId_authTime: { userId: signIn.uid, authTime: signIn.authTime } },
    create: { userId: signIn.uid, authTime: signIn.authTime, expiresAt: now, verifiedAt: now },
    update: { verifiedAt: now, codeHash: null },
  });
  rememberVerified(signIn, now);
}

/** Rows that can no longer be used: unconfirmed after a day, confirmed after the session window. */
export function staleLoginOtpWhere(now = Date.now()) {
  return {
    OR: [
      { verifiedAt: null, createdAt: { lt: new Date(now - 24 * 60 * 60 * 1000) } },
      { verifiedAt: { lt: new Date(now - SESSION_MS) } },
    ],
  };
}
