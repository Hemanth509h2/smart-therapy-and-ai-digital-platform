// Therapist-specific plans (2026-12-09): an admin can make a plan for one
// professional by setting Plan.ownerTherapistId (Admin > Plans). Only that
// professional sees it on their Plans page or can buy it; it never appears in
// anyone else's list. Plans with no owner are the normal catalog.
//
// (This replaces therapist-built custom plans. Plans therapists built that way
// before 2026-12-09 are now ordinary therapist-specific plans.)
import type { Plan } from '.prisma/app-client';

/** Null when `therapistId` may buy `plan`; else the error to answer with. */
export function planOwnerProblem(
  plan: Pick<Plan, 'ownerTherapistId'>,
  therapistId: string,
): { status: number; error: string } | null {
  if (!plan.ownerTherapistId || plan.ownerTherapistId === therapistId) return null;
  return { status: 404, error: 'That plan is no longer available. Choose another plan on the Plans page.' };
}
