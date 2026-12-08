'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiFetchCached, promptForPlan } from '@/lib/api';
import { useAuthStore } from '@/store/useAuthStore';

/**
 * Whether the therapist has an active plan: true / false, or null while it is
 * loading or couldn't be checked. Same source as the "no active plan" banner
 * (GET /api/subscriptions → `current`). The backend enforces the plan anyway
 * (402 PLAN_REQUIRED); this is for hiding what the therapist can't use.
 */
export function useActivePlan(therapistId: string | undefined): boolean | null {
  const [active, setActive] = useState<boolean | null>(null);

  useEffect(() => {
    if (!therapistId) return;
    let cancelled = false;
    apiFetchCached(`/api/subscriptions?therapistId=${encodeURIComponent(therapistId)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data) setActive(!!data.current);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [therapistId]);

  return active;
}

/**
 * Runs `go` (e.g. opening the Add Client form), unless the therapist is known
 * to have no active plan: then the "Choose a plan" pop-up opens instead.
 * While the plan is still loading it lets `go` run; the backend refuses the
 * action anyway (402 PLAN_REQUIRED), which opens the same pop-up.
 */
export function usePlanGate(): (action: string, go: () => void) => void {
  const role = useAuthStore((s) => s.role);
  const therapistId = useAuthStore((s) => s.profile?.id as string | undefined);
  const active = useActivePlan(role === 'THERAPIST' ? therapistId : undefined);
  return useCallback(
    (action: string, go: () => void) =>
      active === false ? promptForPlan(`You need an active plan to ${action}. Choose a plan to continue.`) : go(),
    [active]
  );
}
