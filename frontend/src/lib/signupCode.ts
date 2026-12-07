import { apiFetch } from '@/lib/api';

/**
 * Email confirmation codes for new email-and-password accounts.
 *
 * Before a password sign-up can create its STAAD account, it enters a 6-digit
 * code emailed to it (the backend answers 403 EMAIL_NOT_VERIFIED until then).
 * Existing accounts and Google sign-ups are never asked.
 * See backend-express/src/lib/auth/signupCode.ts.
 */

export type SendResult =
  | { required: false }
  | { required: true; challenge: string; sentTo: string; resendIn: number; expiresIn: number; length: number };

export class SignupCodeError extends Error {
  constructor(message: string, public code?: string, public status?: number) {
    super(message);
  }
}

async function post<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await apiFetch(path, {
      method: 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new SignupCodeError('No internet connection. Check your connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new SignupCodeError(data.error || 'Something went wrong. Please try again.', data.code, res.status);
  return data as T;
}

/** Emails a code to the signed-in account, or says none is needed. */
export const sendSignupCode = () => post<SendResult>('/api/auth/signup-code/send');

/** Confirms the account's email with the emailed code. */
export const verifySignupCode = (code: string, challenge: string) =>
  post<{ ok: true }>('/api/auth/signup-code/verify', { code, challenge });

// The pending code survives a page reload (the challenge is needed to check it).
const KEY = 'staad-signup-code';
export type Pending = { uid: string; challenge: string; sentTo: string; length: number; expiresAt: number; resendAt: number };

export function readPending(uid: string): Pending | null {
  try {
    const p = JSON.parse(sessionStorage.getItem(KEY) || 'null') as Pending | null;
    return p && p.uid === uid && p.expiresAt > Date.now() ? p : null;
  } catch {
    return null;
  }
}

export function savePending(p: Pending | null) {
  try {
    if (p) sessionStorage.setItem(KEY, JSON.stringify(p));
    else sessionStorage.removeItem(KEY);
  } catch {}
}
