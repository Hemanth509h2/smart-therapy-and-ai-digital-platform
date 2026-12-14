'use client';

// Where a client lands when the therapist ends the call and the browser would
// not let the session tab close itself (see app/session/[sessionId]/page.tsx),
// when a guest leaves the call themselves (?left=1), or after the therapist
// removed them from the call (?removed=1). Public: guests have no
// account, so they must never be sent to the login page.

import { useEffect, useState } from 'react';
import { auth } from '@/lib/firebase';
import CrisisHelpline from '@/components/CrisisHelpline';

// Invite tokens are URL-safe ids; anything else is ignored rather than put in a link.
const TOKEN_RE = /^[A-Za-z0-9_-]{8,200}$/;

export default function SessionEndedPage() {
  const [reason, setReason] = useState<'ended' | 'left' | 'removed'>('ended');
  // The guest's invite token (from ?invite= when they left, or the one the
  // join page remembered) so they can rejoin with one tap. Not offered once
  // the therapist has ended the session: the link has expired then.
  const [invite, setInvite] = useState<string | null>(null);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const r = q.get('removed') === '1' ? 'removed' : q.get('left') === '1' ? 'left' : 'ended';
    setReason(r);
    let stored: string | null = null;
    try {
      stored = sessionStorage.getItem('inviteToken');
    } catch {}
    const token = q.get('invite') || stored;
    if (r !== 'ended' && token && TOKEN_RE.test(token)) setInvite(token);
    // Sign out the throwaway guest identity from the invite link. Done here,
    // not in the session room, so the sign-out can't trigger a redirect to /auth.
    auth.authStateReady().then(() => {
      if (auth.currentUser?.uid?.startsWith('guest:')) auth.signOut().catch(() => {});
    });
    // One more try: some in-app browsers (e.g. WhatsApp's) allow it here.
    // Not when the guest can rejoin from this page.
    if (r === 'ended' || !token) window.close();
  }, []);

  return (
    <div className="flex min-h-screen w-full items-center justify-center px-4 py-10" style={{ background: '#0d1614', color: '#fff' }}>
      <div className="w-full max-w-sm text-center">
        <h1 className="text-xl font-semibold" style={{ color: '#fff' }}>
          {reason === 'left' ? 'You left the session' : 'Session ended'}
        </h1>
        {/* Light text on the dark page (~11:1), not --ink-muted (≈2.7:1 here). */}
        <p className="mt-2 text-sm leading-relaxed" style={{ color: 'rgba(255,255,255,0.82)' }}>
          {reason === 'left'
            ? invite
              ? 'You can rejoin while your therapist is still in the session. Otherwise you can close this tab.'
              : 'To rejoin, open the invite link your therapist sent you again. Otherwise you can close this tab.'
            : reason === 'removed'
              ? invite
                ? 'Your therapist removed you from the call. You can ask to join again and wait to be let in, or close this tab.'
                : 'Your therapist removed you from the call. To join again, open your invite link and wait to be let in. Otherwise you can close this tab.'
              : 'Your therapist has ended the session. You can close this tab now.'}
        </p>
        {invite && (
          <a
            href={`/join/${encodeURIComponent(invite)}`}
            className="mt-6 inline-flex w-full items-center justify-center rounded-xl py-3 font-semibold"
            style={{ background: '#237a49', color: '#fff' }}
          >
            Rejoin session
          </a>
        )}
        <CrisisHelpline style={{ marginTop: 28, color: '#fff' }} />
      </div>
    </div>
  );
}
