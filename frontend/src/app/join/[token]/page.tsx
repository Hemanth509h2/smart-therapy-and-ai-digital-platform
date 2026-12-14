'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { signInWithCustomToken } from 'firebase/auth';
import { auth } from '@/lib/firebase';
import { apiFetch } from '@/lib/api';
import { apiErrorMessage, caughtErrorMessage, networkErrorMessage } from '@/lib/apiError';
import CrisisHelpline from '@/components/CrisisHelpline';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Heart, Video, ShieldCheck, Loader2 } from 'lucide-react';
import { toast } from '@/components/practice/ui';

interface InviteInfo {
  firstName: string;
  therapistName: string;
  status: string;
}

/**
 * Guest landing page for invite links (/join/<token>). The patient needs NO
 * account: we sign in to Firebase anonymously (invisible — used only for
 * Firestore/LiveKit access), claim the invite server-side, and drop them
 * straight into the session room.
 */
export default function GuestJoinPage() {
  // Next 15+ passes `params` as a Promise; read the route segment directly.
  const params = useParams<{ token: string }>();
  const { token } = params;
  const router = useRouter();

  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [joining, setJoining] = useState(false);
  const [loading, setLoading] = useState(true);
  // The session behind this link has ended (410): the link can't be used again.
  const [ended, setEnded] = useState(false);
  // The invite couldn't be checked (offline, or the server failed): unlike a
  // bad link, this is worth retrying.
  const [unreachable, setUnreachable] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setUnreachable(false);
    apiFetch(`/api/invites/${token}`)
      .then(async (res) => {
        if (res.status === 410) {
          if (!cancelled) setEnded(true);
          return { invite: null };
        }
        // 5xx: STAAD is having trouble, not the link.
        if (res.status >= 500) {
          if (!cancelled) setUnreachable(true);
          return { invite: null };
        }
        // 404 / 400 etc.: the link itself is not valid.
        if (!res.ok) return { invite: null };
        return res.json();
      })
      .then((data) => !cancelled && setInvite(data?.invite ?? null))
      // apiFetch rejects only when the request never got a response.
      .catch(() => !cancelled && setUnreachable(true))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [token, attempt]);

  const join = async () => {
    setJoining(true);
    try {
      // Claim the invite first — the backend generates a guest identity and
      // mints a custom token for it (no anonymous sign-in provider needed).
      const res = await apiFetch(`/api/invites/${token}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (res.status === 410) {
        setInvite(null);
        setEnded(true);
        return;
      }
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'join the session'));
      const data = await res.json().catch(() => ({}));
      await signInWithCustomToken(auth, data.guestToken);
      sessionStorage.setItem('guestName', data.clientName || 'Guest');
      // Lets /session-ended offer "Rejoin session" after the guest leaves.
      sessionStorage.setItem('inviteToken', token);
      router.push(`/session/${data.sessionId}?guest=1`);
    } catch (e: any) {
      if (e?.code === 'auth/operation-not-allowed') {
        toast('Guest access is not enabled yet. Please ask your therapist for an account link instead.', 'error');
      } else if (e?.code === 'auth/network-request-failed') {
        toast(networkErrorMessage('join the session'), 'error');
      } else {
        toast(caughtErrorMessage(e, 'join the session'), 'error');
      }
      setJoining(false);
    }
  };

  return (
    <div
      className="flex min-h-screen w-full items-center justify-center px-4"
      style={{ background: 'var(--page-bg)' }}
    >
      <Card
        className="w-full max-w-md border shadow-[var(--glass-shadow)] rounded-2xl bg-white dark:bg-[#16221e] animate-scale-in"
        style={{ borderColor: 'var(--glass-border)' }}
      >
        <CardHeader className="space-y-2 text-center pb-4">
          <CardTitle className="flex justify-center">
            <img src="/assests/staad-logo-horizontal.svg" alt="STAAD" style={{ height: 64, width: 'auto' }} />
          </CardTitle>
          <CardDescription className="font-medium" style={{ color: 'var(--ink-muted)' }}>
            Your therapist invited you to a session
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {loading && (
            <div className="flex items-center justify-center gap-2 py-6" style={{ color: 'var(--ink-muted)' }}>
              <Loader2 className="h-5 w-5 animate-spin" /> Loading your invite…
            </div>
          )}

          {!loading && invite && (
            <>
              <div
                className="rounded-xl p-4 text-center"
                style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}
              >
                <p className="text-lg font-semibold" style={{ color: 'var(--ink)' }}>
                  Hi {invite.firstName} 👋
                </p>
                <p className="mt-1 text-sm" style={{ color: 'var(--ink-muted)' }}>
                  <strong>{invite.therapistName}</strong> is waiting for you in a calm, private space.
                  No account or password needed.
                </p>
              </div>

              <div className="space-y-2 text-sm" style={{ color: 'var(--ink-muted)' }}>
                <div className="flex items-center gap-2">
                  <Video className="h-4 w-4" style={{ color: 'var(--sage)' }} /> Live video session with your therapist
                </div>
                <div className="flex items-center gap-2">
                  <Heart className="h-4 w-4" style={{ color: 'var(--sage)' }} /> Gentle, playful activities together
                </div>
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4" style={{ color: 'var(--sage)' }} /> Private — your therapist decides who can join
                </div>
              </div>

              <Button
                onClick={join}
                disabled={joining}
                className="w-full transition-all rounded-xl py-5 font-semibold"
                style={{ background: 'var(--sage)', color: '#fff', border: 'none' }}
              >
                {joining ? (
                  <span className="flex items-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin" /> Joining…
                  </span>
                ) : (
                  'Join session'
                )}
              </Button>
              <p className="text-center text-xs" style={{ color: 'var(--ink-muted)' }}>
                By joining you agree to STAAD&apos;s{' '}
                <a href="/terms" target="_blank" rel="noopener" className="font-semibold underline" style={{ color: 'var(--sage)' }}>
                  Terms &amp; Conditions
                </a>{' '}
                and{' '}
                <a href="/privacy" target="_blank" rel="noopener" className="font-semibold underline" style={{ color: 'var(--sage)' }}>
                  Privacy Policy
                </a>
                . AI features only run if you agree to them in the session. Questions or complaints about your data:{' '}
                <a href="/privacy#contact" target="_blank" rel="noopener" className="font-semibold underline" style={{ color: 'var(--sage)' }}>
                  Grievance Officer
                </a>
                .
              </p>
              <CrisisHelpline compact style={{ color: 'var(--ink)' }} />
            </>
          )}

          {!loading && !invite && ended && (
            <div className="py-4 text-center">
              <p className="text-base font-semibold" style={{ color: 'var(--ink)' }}>
                This session has ended
              </p>
              <p className="mt-1 text-sm" style={{ color: 'var(--ink-muted)' }}>
                This link can no longer be used. Your therapist will send you a new link for your next session.
              </p>
            </div>
          )}

          {!loading && !invite && !ended && unreachable && (
            <div role="alert" className="py-4 text-center">
              <p className="text-base font-semibold" style={{ color: 'var(--ink)' }}>
                We couldn&apos;t reach STAAD
              </p>
              <p className="mt-1 text-sm" style={{ color: 'var(--ink-muted)' }}>
                Check your internet connection, then try again.
              </p>
              <Button
                onClick={() => setAttempt((a) => a + 1)}
                className="mt-4 rounded-xl px-6 py-4 font-semibold"
                style={{ background: 'var(--sage)', color: '#fff', border: 'none' }}
              >
                Retry
              </Button>
            </div>
          )}

          {!loading && !invite && !ended && !unreachable && (
            <p className="py-4 text-center text-sm font-medium" style={{ color: 'var(--ink-muted)' }}>
              This invite link is not valid. Ask your therapist for a new one.
            </p>
          )}

          {!loading && !invite && <CrisisHelpline compact style={{ color: 'var(--ink)' }} />}
        </CardContent>
      </Card>
    </div>
  );
}
