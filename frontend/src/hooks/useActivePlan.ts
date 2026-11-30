'use client';

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';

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
    apiFetch(`/api/subscriptions?therapistId=${encodeURIComponent(therapistId)}`)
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
