'use client';

// Admin "Try module": opens one module on its own, in the same stage the
// session room uses, so admins can test it without a client, a session or a
// plan. The backend gives each admin a private Firestore room
// (POST /api/admin/modules/preview) because modules keep their state there.
// The stage itself is ModulePreviewRoom, shared with the therapist's
// /modules/try/[moduleId] page.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { RC } from '@/components/session/roomTheme';
import ModulePreviewRoom from '@/components/session/ModulePreviewRoom';
import { EmptyState, Spinner, useAdmin } from '@/components/admin/kit';
import { adminFetch } from '@/lib/adminApi';
import { caughtErrorMessage } from '@/lib/apiError';
import { ALL_MODULES } from '@/lib/modules';

export default function TryModulePage() {
  // Next 15+ passes `params` as a Promise; read the route segment directly.
  const params = useParams<{ moduleId: string }>();
  const { moduleId } = params;
  const { uid, role, can } = useAdmin();
  const router = useRouter();
  const mod = ALL_MODULES.find((m) => m.id === moduleId);

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!uid) router.push('/auth');
    else if (role && role !== 'ADMIN') router.push('/');
  }, [uid, role, router]);

  const allowed = role === 'ADMIN' && can('content');

  useEffect(() => {
    if (!allowed || !mod) return;
    let cancelled = false;
    adminFetch<{ sessionId: string }>('/api/admin/modules/preview', { method: 'POST', action: 'open the module preview' })
      .then((data) => !cancelled && setSessionId(data.sessionId))
      .catch((e) => !cancelled && setError(caughtErrorMessage(e, 'open the module preview')));
    return () => {
      cancelled = true;
    };
  }, [allowed, mod]);

  if (role !== 'ADMIN') {
    return (
      <div className="flex h-screen items-center justify-center">
        <Spinner />
      </div>
    );
  }

  if (!allowed || !mod || error) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 px-4" style={{ background: RC.pageBg }}>
        <EmptyState
          title={!allowed ? 'No access' : !mod ? 'Module not found' : "Couldn't open the module"}
          body={
            !allowed
              ? "Your admin role doesn't include the module library. Ask a super admin if you need it."
              : !mod
                ? 'This module does not exist. It may have been renamed or removed.'
                : error ?? undefined
          }
        />
        <Link href="/admin/modules" className="text-sm font-semibold" style={{ color: RC.greenDark }}>
          Back to Module library
        </Link>
      </div>
    );
  }

  return (
    <ModulePreviewRoom
      mod={mod}
      sessionId={sessionId}
      backLabel="Module library"
      onBack={() => router.push('/admin/modules')}
    />
  );
}
