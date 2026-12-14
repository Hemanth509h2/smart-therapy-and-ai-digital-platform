// Hands the email typed on the sign-in page to /forgot-password. Kept in
// sessionStorage rather than the URL so the address stays out of browser
// history and server logs.

const KEY = 'staad.forgotPasswordEmail';

export function handOverForgotEmail(email: string): void {
  try {
    if (email) sessionStorage.setItem(KEY, email);
    else sessionStorage.removeItem(KEY);
  } catch {}
}

/** The handed-over email (read once), or ''. */
export function takeForgotEmail(): string {
  try {
    const v = sessionStorage.getItem(KEY) || '';
    sessionStorage.removeItem(KEY);
    return v;
  } catch {
    return '';
  }
}
