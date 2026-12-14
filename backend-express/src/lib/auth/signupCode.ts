import { createHmac, randomInt, timingSafeEqual } from 'crypto';
import { isWorkers } from '@/lib/core/runtime';

/**
 * Email confirmation codes for new email-and-password accounts.
 *
 * A password sign-up must prove it owns its email address before its STAAD
 * account (the User row) can be created: POST /api/users/profile answers
 * 403 EMAIL_NOT_VERIFIED until it has. routes/signup-code.ts emails a 6-digit
 * code and, when it's entered, marks the Firebase user emailVerified, so the
 * check is done once per account. Existing accounts (they already have a User
 * row), Google sign-ups (Google has verified the email) and invite guests
 * (custom tokens) are never asked.
 *
 * Nothing is stored: /send returns a challenge, `<expiresAtMs>.<mac>`, where
 * mac is an HMAC with a server secret over the uid, email, expiry and code.
 * The browser holds the challenge and sends it back with the code; without
 * the secret it can't be used to recover the code. Wrong tries are limited
 * per account by the shared rate limiter.
 *
 * Off switch: SIGNUP_EMAIL_CODE=off. Development servers without SMTP print
 * the code to the server log instead of emailing it.
 */

export const CODE_LENGTH = 6;
export const CODE_TTL_MS = 10 * 60 * 1000;
/** Wait between two emails for the same account. */
export const RESEND_MS = 30 * 1000;

export function signupCodeEnabled(env = process.env): boolean {
  const v = env.SIGNUP_EMAIL_CODE?.trim().toLowerCase();
  return !(v === 'off' || v === 'false' || v === '0' || v === 'no');
}

function secret(env = process.env): string {
  const s = env.SIGNUP_CODE_SECRET || env.UNSUBSCRIBE_SECRET || env.STT_TOKEN_SECRET || '';
  if (s) return s;
  // Local development only; production must set one of the secrets above.
  return env.NODE_ENV !== 'production' && !env.VERCEL && !isWorkers() ? 'staad-dev-signup-code' : '';
}

export function signupCodeConfigured(): boolean {
  return secret() !== '';
}

/**
 * Must this token's account confirm its email before its profile is created?
 * Only email-and-password sign-ins whose email isn't verified yet.
 */
export function needsEmailCode(decoded: any): boolean {
  if (!signupCodeEnabled() || !decoded) return false;
  return decoded.firebase?.sign_in_provider === 'password' && decoded.email_verified !== true;
}

export function newCode(): string {
  return String(randomInt(0, 10 ** CODE_LENGTH)).padStart(CODE_LENGTH, '0');
}

function mac(uid: string, email: string, expiresAt: number, code: string): string {
  return createHmac('sha256', secret())
    .update(`signup-code:${uid}:${email.trim().toLowerCase()}:${expiresAt}:${code}`)
    .digest('base64url');
}

export function issueChallenge(uid: string, email: string, code: string, now = Date.now()): { challenge: string; expiresAt: number } {
  const expiresAt = now + CODE_TTL_MS;
  return { challenge: `${expiresAt}.${mac(uid, email, expiresAt, code)}`, expiresAt };
}

export function checkChallenge(challenge: string, uid: string, email: string, code: string, now = Date.now()): 'ok' | 'expired' | 'wrong' {
  const [expRaw, given] = String(challenge).split('.');
  const expiresAt = Number(expRaw);
  if (!given || !Number.isSafeInteger(expiresAt)) return 'expired';
  if (expiresAt < now) return 'expired';
  const a = Buffer.from(given);
  const b = Buffer.from(mac(uid, email, expiresAt, code));
  return a.length === b.length && timingSafeEqual(a, b) ? 'ok' : 'wrong';
}

/** "a•••@example.com", to show where the code went without spelling out the address. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return email;
  return `${local.slice(0, 1)}${'•'.repeat(Math.max(1, Math.min(local.length - 1, 5)))}@${domain}`;
}
