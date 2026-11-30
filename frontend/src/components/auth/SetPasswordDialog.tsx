'use client';

// Shown after every Google sign-in while the account has no password: lets
// the user add one to the same account, so they can also sign in with email
// and password. The password is linked to the Firebase user
// (linkWithCredential), so it is one account either way. "Skip for now" (or
// closing the dialog) carries on without one; they are asked again on their
// next Google sign-in.

import { useState } from 'react';
import { EmailAuthProvider, linkWithCredential, type User } from 'firebase/auth';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { toast } from '@/components/practice/ui';

// Same minimum as the sign-up form on /auth.
const MIN_PASSWORD = 8;

export default function SetPasswordDialog({
  user,
  onDone,
}: {
  /** The Google user who just signed in without a password; null keeps it closed. */
  user: User | null;
  /** Called once the password is set or the user skips. */
  onDone: () => void;
}) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user?.email) return onDone();
    if (password.length < MIN_PASSWORD) return setError(`Use at least ${MIN_PASSWORD} characters.`);
    if (password !== confirm) return setError("The two passwords don't match.");
    setError(null);
    setSaving(true);
    try {
      await linkWithCredential(user, EmailAuthProvider.credential(user.email, password));
      toast('Password set. You can now also sign in with your email and password.', 'success');
      onDone();
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/provider-already-linked') {
        // This account already has a password; nothing to do.
        onDone();
        return;
      }
      setError(linkErrorMessage(code));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={!!user} modal onOpenChange={(open) => !open && !saving && onDone()}>
      <DialogContent className="sm:max-w-md p-6">
        <DialogTitle className="font-heading text-xl" style={{ color: 'var(--ink)' }}>
          Set a password
        </DialogTitle>
        <DialogDescription style={{ color: 'var(--ink-muted)' }}>
          You signed in with Google. Add a password so you can also sign in with{' '}
          <strong style={{ color: 'var(--ink)' }}>{user?.email}</strong> and a password.
        </DialogDescription>

        <form onSubmit={submit} className="grid gap-4" noValidate>
          <div className="grid gap-1.5">
            <Label htmlFor="set-password">New password</Label>
            <Input
              id="set-password"
              type="password"
              autoComplete="new-password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-describedby="set-password-hint"
            />
            <p id="set-password-hint" className="text-xs" style={{ color: 'var(--ink-muted)' }}>
              At least {MIN_PASSWORD} characters.
            </p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="set-password-confirm">Confirm password</Label>
            <Input
              id="set-password-confirm"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </div>

          {error && (
            <p role="alert" className="text-sm text-red-700 dark:text-red-400">
              {error}
            </p>
          )}

          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button type="button" variant="ghost" onClick={onDone} disabled={saving}>
              Skip for now
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? 'Saving…' : 'Set password'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function linkErrorMessage(code: string): string {
  switch (code) {
    case 'auth/weak-password':
    case 'auth/password-does-not-meet-requirements':
      return 'That password is too weak. Try a longer one with a mix of letters, numbers and symbols.';
    case 'auth/requires-recent-login':
      return 'For your security, sign in with Google again, then set your password.';
    case 'auth/credential-already-in-use':
    case 'auth/email-already-in-use':
      return 'Another account already uses this email with a password. Sign in with that password instead.';
    case 'auth/network-request-failed':
      return "We couldn't reach the server. Check your internet connection and try again.";
    default:
      return "We couldn't set your password. Please try again, or skip for now.";
  }
}
