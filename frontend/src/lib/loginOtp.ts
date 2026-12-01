import { EmailAuthProvider, reauthenticateWithCredential, type User } from 'firebase/auth';
import { apiFetch } from '@/lib/api';

/**
 * Email sign-in codes: the second step of an email-and-password sign-in.
 *
 * The backend refuses an email-and-password session (401 OTP_REQUIRED) until
 * the 6-digit code it emailed has been entered on /auth. Google sign-ins never
 * need one. See backend-express/src/lib/auth/loginOtp.ts.
 */

export type SendResult =
  | { required: false }
  | { required: true; sentTo: string; resendIn: number; expiresIn: number; length: number };

export class LoginCodeError extends Error {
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
    throw new LoginCodeError('No internet connection. Check your connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new LoginCodeError(data.error || 'Something went wrong. Please try again.', data.code, res.status);
  return data as T;
}

/** Emails a code for the current sign-in, or says none is needed. */
export const sendLoginCode = () => post<SendResult>('/api/auth/otp/send');

/** Confirms the current sign-in with the emailed code. */
export const verifyLoginCode = (code: string) => post<{ ok: true }>('/api/auth/otp/verify', { code });

/**
 * Re-enter the password for a step-up check (admin actions, account deletion)
 * without asking for a new emailed code: Firebase gives the session a new
 * sign-in time, so hand the already-confirmed session over to it.
 */
export async function reauthenticateWithPassword(user: User, password: string): Promise<void> {
  const previousToken = await user.getIdToken().catch(() => null);
  await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email ?? '', password));
  await user.getIdToken(true);
  if (previousToken) await post('/api/auth/otp/carry', { previousToken });
}
