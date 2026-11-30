'use client';

// Therapist "Open module": one module on its own, without starting a session —
// to preview it, or to run it with a client sitting in the same room. The
// backend gives each therapist a private Firestore room
// (POST /api/modules/preview) because modules keep their state there. Nothing
// here is tied to a client, so nothing is saved to a client's record.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { RC } from '@/components/session/roomTheme';
import ModulePreviewRoom from '@/components/session/ModulePreviewRoom';
import { EmptyState, Spinner } from '@/components/admin/kit';
import { apiFetch } from '@/lib/api';
import { apiErrorMessage, caughtErrorMessage } from '@/lib/apiError';
import { ALL_MODULES, resolveAllowedModuleIds } from '@/lib/modules';
import { useAuthStore } from '@/store/useAuthStore';
import { useTherapistGuard } from '@/hooks/usePracticeData';
import { useModuleSettings } from '@/hooks/useModuleSettings';
import { useActivePlan } from '@/hooks/useActivePlan';

export default function OpenModulePage() {
  const { moduleId } = useParams<{ moduleId: string }>();
  const router = useRouter();
  useTherapistGuard();
  const { role, profile } = useAuthStore();
  const { disabled } = useModuleSettings();
  const mod = ALL_MODULES.find((m) => m.id === moduleId);

  // Same rules as the Modules page: the therapist's plan grants the module and
  // an admin hasn't switched it off.
  const isTherapist = role === 'THERAPIST';
  const permitted = !!mod && resolveAllowedModuleIds(profile).includes(mod.id) && !disabled.has(mod.id);
  // Needs an active plan (the backend refuses the room without one too).
  const hasPlan = useActivePlan(isTherapist ? profile?.id : undefined);

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isTherapist || !mod || hasPlan === false) return;
    let cancelled = false;
    const action = 'open the module';
    apiFetch('/api/modules/preview', { method: 'POST' })
      .then(async (res) => {
        if (!res.ok) throw new Error(await apiErrorMessage(res, action));
        const data: { sessionId: string } = await res.json();
        if (!cancelled) setSessionId(data.sessionId);
      })
      .catch((e) => !cancelled && setError(caughtErrorMessage(e, action)));
    return () => {
      cancelled = true;
    };
  }, [isTherapist, mod, hasPlan]);

  if (hasPlan === false) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 px-4" style={{ background: RC.pageBg }}>
        <EmptyState
          title="An active plan is needed"
          body="You need an active plan to open modules. Choose a plan to continue."
        />
        <div className="flex gap-4 text-sm font-semibold">
          <Link href="/plans" style={{ color: RC.greenDark }}>
            Choose a plan
          </Link>
          <Link href="/modules" style={{ color: RC.inkMuted }}>
            Back to Modules
          </Link>
        </div>
      </div>
    );
  }

  if (!isTherapist) {
    return (
      <div className="flex h-screen items-center justify-center" style={{ background: RC.pageBg }}>
        <Spinner />
      </div>
    );
  }

  if (!mod || !permitted || error) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 px-4" style={{ background: RC.pageBg }}>
        <EmptyState
          title={!mod ? 'Module not found' : !permitted ? 'Module not available' : "Couldn't open the module"}
          body={
            !mod
              ? 'This module does not exist. It may have been renamed or removed.'
              : !permitted
                ? 'That module is not enabled for your account yet.'
                : error ?? undefined
          }
        />
        <Link href="/modules" className="text-sm font-semibold" style={{ color: RC.greenDark }}>
          Back to Modules
        </Link>
      </div>
    );
  }

  return (
    <ModulePreviewRoom
      mod={mod}
      sessionId={sessionId}
      backLabel="Modules"
      onBack={() => router.push('/modules')}
      badge="No session"
      clientLabel="As client"
    />
  );
}
