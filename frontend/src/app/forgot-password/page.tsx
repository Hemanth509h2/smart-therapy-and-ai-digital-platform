'use client';

// "Forgot password?" from the sign-in page. Asks for the account's email and
// has the backend (POST /api/auth/password-reset) email a single-use link to
// /reset-password. The answer is the same whether or not an account exists,
// so this page never says which emails are registered.
//
// The sign-in page hands over whatever email was already typed
// (lib/forgotPassword.ts).

import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Loader2, Mail, MailCheck } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { FormError, PRIMARY_BTN } from '@/components/auth/NewPasswordFields';
import { AuthCardShell, BackToSignIn } from '@/components/auth/AuthCardShell';
import { takeForgotEmail } from '@/lib/forgotPassword';

// The backend sends at most 3 reset emails per address an hour.
const RESEND_AFTER_S = 60;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [wait, setWait] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const handed = takeForgotEmail();
    if (handed) setEmail(handed);
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  const send = async (target: string) => {
    if (!EMAIL_RE.test(target)) {
      setError('Enter a valid email address, like name@example.com.');
      inputRef.current?.focus();
      return;
    }
    setError('');
    setSending(true);
    try {
      const res = await apiFetch('/api/auth/password-reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: target }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error || "We couldn't send the reset email. Please try again, or contact support.");
        return;
      }
      setSentTo(target);
      setWait(RESEND_AFTER_S);
    } catch {
      setError('No internet connection. Check your connection and try again.');
    } finally {
      setSending(false);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void send(email.trim());
  };

  const useAnother = () => {
    setSentTo('');
    setError('');
    setWait(0);
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  return (
    <AuthCardShell labelledBy="fp-title">
      <div
        className="flex h-12 w-12 items-center justify-center rounded-2xl"
        style={{ background: 'var(--sage-light)', color: 'var(--sage)', border: '1px solid var(--glass-border)' }}
      >
        {sentTo ? <MailCheck className="h-6 w-6" /> : <Mail className="h-6 w-6" />}
      </div>

      <h1 id="fp-title" className="mt-4 font-heading text-2xl leading-tight" style={{ color: 'var(--ink)' }}>
        {sentTo ? 'Check your email' : 'Forgot your password?'}
      </h1>

      {!sentTo ? (
        <>
          <p className="mt-2 text-sm" style={{ color: 'var(--ink-muted)' }}>
            Enter the email you sign in with. We&rsquo;ll send you a link to choose a new password.
          </p>

          <form onSubmit={submit} className="mt-6 space-y-5" noValidate>
            <div className="space-y-1">
              <Label htmlFor="fp-email" className="font-medium" style={{ color: 'var(--ink-muted)' }}>
                Email
              </Label>
              <Input
                ref={inputRef}
                id="fp-email"
                type="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (error) setError('');
                }}
                autoComplete="email"
                inputMode="email"
                placeholder="you@domain.com"
                aria-invalid={error ? true : undefined}
                className="h-11 rounded-xl border text-[15px] focus-visible:ring-[var(--sage)]/40"
                style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--ink)' }}
              />
            </div>
            {error && <FormError>{error}</FormError>}
            <Button type="submit" disabled={sending} className={PRIMARY_BTN}>
              {sending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {sending ? 'Sending…' : 'Send reset link'}
            </Button>
          </form>

          <BackToSignIn icon={<ArrowLeft className="h-4 w-4" />} />
        </>
      ) : (
        <>
          <p className="mt-2 text-sm" style={{ color: 'var(--ink-muted)' }}>
            If there&rsquo;s a STAAD account for
          </p>
          <p
            className="mt-1.5 inline-block max-w-full truncate rounded-full px-3 py-1 text-sm font-semibold"
            style={{ background: 'var(--sage-light)', color: 'var(--ink)', border: '1px solid var(--glass-border)' }}
            title={sentTo}
          >
            {sentTo}
          </p>
          <p className="mt-2 text-sm" style={{ color: 'var(--ink-muted)' }}>
            we&rsquo;ve emailed it a link to reset the password. The link works once and expires in about an hour.
          </p>
          <ul className="mt-4 list-disc space-y-1 pl-5 text-sm" style={{ color: 'var(--ink-muted)' }}>
            <li>It can take a minute or two to arrive.</li>
            <li>Check your spam or promotions folder too.</li>
          </ul>

          {error && (
            <div className="mt-4">
              <FormError>{error}</FormError>
            </div>
          )}

          <Button
            type="button"
            onClick={() => void send(sentTo)}
            disabled={sending || wait > 0}
            className={`${PRIMARY_BTN} mt-6`}
          >
            {sending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {sending ? 'Sending…' : wait > 0 ? `Resend link in ${wait}s` : 'Resend link'}
          </Button>
          <div className="mt-3 flex justify-center">
            <button
              type="button"
              onClick={useAnother}
              className="text-sm font-semibold hover:underline"
              style={{ color: 'var(--sage)' }}
            >
              Use a different email
            </button>
          </div>

          <BackToSignIn icon={<ArrowLeft className="h-4 w-4" />} />
        </>
      )}
    </AuthCardShell>
  );
}
