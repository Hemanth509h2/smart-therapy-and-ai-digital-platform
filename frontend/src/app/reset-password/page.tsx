'use client';

// Opened from the "Reset your STAAD password" email (sent by the backend via
// POST /api/auth/password-reset). The link carries Firebase's one-time code
// (?oobCode=…); this page checks it, then sets the new password with it.
// Public: the person is signed out. Same frame as /auth and /forgot-password
// (AuthCardShell). After saving, it asks the backend to email a "your password
// was changed" notice (POST /api/auth/password-reset/done).

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { confirmPasswordReset, verifyPasswordResetCode } from 'firebase/auth';
import { ArrowLeft, CircleCheck, KeyRound, Loader2, TriangleAlert } from 'lucide-react';
import { auth } from '@/lib/firebase';
import { Button } from '@/components/ui/button';
import { FormError, NewPasswordFields, PRIMARY_BTN, passwordProblem } from '@/components/auth/NewPasswordFields';
import { AuthCardShell, BackToSignIn } from '@/components/auth/AuthCardShell';
import { apiFetch } from '@/lib/api';

type State = 'checking' | 'ready' | 'invalid' | 'done';

function codeMessage(code: string | undefined) {
  switch (code) {
    case 'auth/expired-action-code':
      return 'This reset link has expired. Links work for about an hour.';
    case 'auth/invalid-action-code':
      return 'This reset link has already been used or is not valid.';
    case 'auth/user-disabled':
      return 'This account has been disabled. Contact support for help.';
    case 'auth/user-not-found':
      return 'This account no longer exists.';
    case 'auth/network-request-failed':
      return 'No internet connection. Check your connection and reload this page.';
    default:
      return "We couldn't check this reset link.";
  }
}

const TITLES: Record<State, string> = {
  checking: 'Checking your link',
  ready: 'Choose a new password',
  invalid: 'This link can’t be used',
  done: 'Password changed',
};

export default function ResetPasswordPage() {
  const [state, setState] = useState<State>('checking');
  const [oobCode, setOobCode] = useState('');
  const [email, setEmail] = useState('');
  const [problem, setProblem] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get('oobCode') || '';
    setOobCode(code);
    if (!code) {
      setProblem('This page needs the link from your reset email.');
      setState('invalid');
      return;
    }
    verifyPasswordResetCode(auth, code)
      .then((addr) => {
        setEmail(addr);
        setState('ready');
      })
      .catch((e) => {
        setProblem(codeMessage((e as { code?: string })?.code));
        setState('invalid');
      });
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const invalid = passwordProblem(password, confirm, { email });
    if (invalid) return setError(invalid);
    setError('');
    setSaving(true);
    try {
      await confirmPasswordReset(auth, oobCode, password);
      setState('done');
      // "Your password was changed" email. The server checks with Firebase
      // that the password really just changed; best effort.
      apiFetch('/api/auth/password-reset/done', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      }).catch(() => {});
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'auth/weak-password' || code === 'auth/password-does-not-meet-requirements') {
        setError('That password is too weak. Make it longer and mix uppercase and lowercase letters, numbers and symbols.');
      } else if (code === 'auth/expired-action-code' || code === 'auth/invalid-action-code') {
        setProblem(codeMessage(code));
        setState('invalid');
      } else {
        setError(codeMessage(code).replace('check this reset link', 'save your new password'));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <AuthCardShell labelledBy="rp-title">
      <StatusIcon state={state} />

      <h1 id="rp-title" className="mt-4 font-heading text-2xl leading-tight" style={{ color: 'var(--ink)' }}>
        {TITLES[state]}
      </h1>

      {state === 'checking' && (
        <p className="mt-2 text-sm" style={{ color: 'var(--ink-muted)' }}>
          One moment while we check your reset link…
        </p>
      )}

      {state === 'ready' && (
        <>
          <p className="mt-2 text-sm" style={{ color: 'var(--ink-muted)' }}>
            Set a new password for
          </p>
          <p
            className="mt-1.5 inline-block max-w-full truncate rounded-full px-3 py-1 text-sm font-semibold"
            style={{ background: 'var(--sage-light)', color: 'var(--ink)', border: '1px solid var(--glass-border)' }}
            title={email}
          >
            {email}
          </p>

          <form onSubmit={submit} className="mt-6 space-y-5" noValidate>
            <NewPasswordFields
              idPrefix="rp"
              password={password}
              confirm={confirm}
              onPassword={setPassword}
              onConfirm={setConfirm}
              context={{ email }}
              autoFocus
            />
            {error && <FormError>{error}</FormError>}
            <Button type="submit" disabled={saving} className={PRIMARY_BTN}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {saving ? 'Saving…' : 'Save new password'}
            </Button>
          </form>

          <BackToSignIn icon={<ArrowLeft className="h-4 w-4" />} />
        </>
      )}

      {state === 'invalid' && (
        <>
          <p className="mt-2 text-sm" style={{ color: 'var(--ink-muted)' }}>
            {problem}
          </p>
          <p className="mt-3 text-sm" style={{ color: 'var(--ink-muted)' }}>
            You can ask for a new link, sent to the same email address.
          </p>
          <Link href="/forgot-password" className="mt-6 block">
            <Button type="button" className={PRIMARY_BTN}>
              Get a new reset link
            </Button>
          </Link>
          <BackToSignIn />
        </>
      )}

      {state === 'done' && (
        <>
          <p className="mt-2 text-sm" style={{ color: 'var(--ink-muted)' }}>
            Your password for <strong style={{ color: 'var(--ink)' }}>{email}</strong> has been changed. Use it the next time you sign in.
          </p>
          <Link href="/auth" className="mt-6 block">
            <Button type="button" className={PRIMARY_BTN}>
              Sign in
            </Button>
          </Link>
        </>
      )}
    </AuthCardShell>
  );
}

function StatusIcon({ state }: { state: State }) {
  const base = 'flex h-12 w-12 items-center justify-center rounded-2xl';
  if (state === 'done') {
    return (
      <div className={`${base} bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-400`}>
        <CircleCheck className="h-6 w-6" />
      </div>
    );
  }
  if (state === 'invalid') {
    return (
      <div className={`${base} bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400`}>
        <TriangleAlert className="h-6 w-6" />
      </div>
    );
  }
  return (
    <div className={base} style={{ background: 'var(--sage-light)', color: 'var(--sage)', border: '1px solid var(--glass-border)' }}>
      {state === 'checking' ? <Loader2 className="h-6 w-6 animate-spin" /> : <KeyRound className="h-6 w-6" />}
    </div>
  );
}
