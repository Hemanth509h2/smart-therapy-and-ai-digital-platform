'use client';

// Shown after every Google sign-in while the account has no password: lets
// the user add one to the same account, so they can also sign in with email
// and password. The password is linked to the Firebase user
// (linkWithCredential), so it is one account either way. "Skip for now" (or
// closing the dialog) carries on without one; they are asked again on their
// next Google sign-in.

import { useState } from 'react';
import { EmailAuthProvider, linkWithCredential, type User } from 'firebase/auth';
import { KeyRound, Loader2 } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/practice/ui';
import { FormError, NewPasswordFields, PRIMARY_BTN, passwordProblem } from '@/components/auth/NewPasswordFields';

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
    const invalid = passwordProblem(password, confirm, { email: user.email, names: [user.displayName] });
    if (invalid) return setError(invalid);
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
      <DialogContent
        // Solid card (the shared dialog background is see-through over this
        // page) and a real dim behind it, so the sign-in page doesn't compete.
        overlayClassName="bg-black/55 supports-backdrop-filter:backdrop-blur-sm"
        className="gap-0 rounded-2xl border bg-white p-6 ring-0 shadow-2xl sm:max-w-md sm:p-8 dark:bg-[#16221e]"
        style={{ borderColor: 'var(--glass-border)' }}
      >
        <div
          className="flex h-12 w-12 items-center justify-center rounded-2xl"
          style={{ background: 'var(--sage-light)', color: 'var(--sage)', border: '1px solid var(--glass-border)' }}
        >
          <KeyRound className="h-6 w-6" />
        </div>

        <DialogTitle className="mt-4 font-heading text-2xl leading-tight" style={{ color: 'var(--ink)' }}>
          Set a password
        </DialogTitle>
        <DialogDescription className="mt-2 text-sm leading-relaxed" style={{ color: 'var(--ink-muted)' }}>
          You signed in with Google. Add a password so you can also sign in with your email and a password.
        </DialogDescription>
        <p
          className="mt-3 inline-block max-w-full truncate justify-self-start rounded-full px-3 py-1 text-sm font-semibold"
          style={{ background: 'var(--sage-light)', color: 'var(--ink)', border: '1px solid var(--glass-border)' }}
          title={user?.email ?? undefined}
        >
          {user?.email}
        </p>

        <form onSubmit={submit} className="mt-6 space-y-5" noValidate>
          <NewPasswordFields
            idPrefix="set-password"
            password={password}
            confirm={confirm}
            onPassword={setPassword}
            onConfirm={setConfirm}
            context={{ email: user?.email, names: [user?.displayName] }}
            autoFocus
          />
          {error && <FormError>{error}</FormError>}
          <div className="space-y-2">
            <Button type="submit" disabled={saving} className={PRIMARY_BTN}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {saving ? 'Saving…' : 'Set password'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={onDone}
              disabled={saving}
              className="h-10 w-full rounded-xl text-sm font-semibold"
              style={{ color: 'var(--ink-muted)' }}
            >
              Skip for now
            </Button>
          </div>
          <p className="text-center text-xs" style={{ color: 'var(--ink-muted)' }}>
            You can keep signing in with Google either way.
          </p>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function linkErrorMessage(code: string): string {
  switch (code) {
    case 'auth/weak-password':
    case 'auth/password-does-not-meet-requirements':
      return 'That password is too weak. Make it longer and mix uppercase and lowercase letters, numbers and symbols.';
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
