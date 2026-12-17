// Free trial: a professional uses one paid plan for free, for a number of days
// set by an admin (Admin > Coupons & offers > Free trial):
//   billing.trial.enabled  on = professionals see "Start free trial" on Plans
//   billing.trial.days     length of the trial
//   billing.trial.planId   the paid plan whose limits the trial gives
//
// A trial is an ordinary Subscription to that plan, so every plan limit and
// gate works unchanged. It is told apart by months = 0 (a paid term is always
// 1 month or more) and ends after `days` instead of whole months. Each
// professional gets one: any earlier months-0 term, even expired, uses it up.
// All tools are open during a trial, so the professional can try each one.
//
// Started by the professional (POST /api/subscriptions/trial, only while trials
// are on) or by an admin (POST /api/admin/therapists/:id/trial, also while off).
import type { Plan } from '.prisma/app-client';
import { appDb } from '@/lib/core/db';
import { getSettings } from '@/lib/core/settings';

export const TRIAL_MONTHS = 0;
const MAX_TRIAL_DAYS = 365;

export const isTrialTerm = (s: { months: number }) => s.months === TRIAL_MONTHS;

export type TrialOffer =
  | { available: true; days: number; planId: string; planName: string }
  | { available: false; reason: string };

/** The configured trial plan and length, or why there is none. `ignoreSwitch`: admins grant while trials are off. */
export async function trialConfig(ignoreSwitch = false): Promise<{ ok: true; plan: Plan; days: number } | { ok: false; reason: string }> {
  const s = await getSettings();
  if (!ignoreSwitch && !s['billing.trial.enabled']) return { ok: false, reason: 'Free trials are off.' };
  const days = Math.floor(Number(s['billing.trial.days']));
  if (!Number.isFinite(days) || days < 1 || days > MAX_TRIAL_DAYS) {
    return { ok: false, reason: `Set the free trial length (1 to ${MAX_TRIAL_DAYS} days) in Admin > Coupons & offers > Free trial.` };
  }
  const planId = String(s['billing.trial.planId'] || '');
  const plan = planId ? await appDb.plan.findUnique({ where: { id: planId } }) : null;
  if (!plan || plan.deletedAt || plan.ownerTherapistId) {
    return { ok: false, reason: 'Choose the plan the free trial gives in Admin > Coupons & offers > Free trial.' };
  }
  return { ok: true, plan, days };
}

/** Why this professional can't start a trial now, or null if they can. */
export async function trialBlocker(therapistId: string): Promise<string | null> {
  const [used, active] = await Promise.all([
    appDb.subscription.findFirst({ where: { therapistId, months: TRIAL_MONTHS }, select: { id: true } }),
    appDb.subscription.findFirst({ where: { therapistId, status: 'ACTIVE', currentPeriodEnd: { gt: new Date() } }, select: { id: true } }),
  ]);
  if (used) return 'The free trial has already been used.';
  if (active) return 'There is already an active plan.';
  return null;
}

/** What the Plans page offers this professional. */
export async function trialOfferFor(therapistId: string): Promise<TrialOffer> {
  const cfg = await trialConfig();
  if (!cfg.ok) return { available: false, reason: cfg.reason };
  const blocked = await trialBlocker(therapistId);
  if (blocked) return { available: false, reason: blocked };
  return { available: true, days: cfg.days, planId: cfg.plan.id, planName: cfg.plan.name };
}

/** Starts the trial. The caller has checked trialBlocker. */
export async function startTrial(therapistId: string, plan: Plan, days: number) {
  const now = new Date();
  return appDb.$transaction(async (tx) => {
    const subscription = await tx.subscription.create({
      data: {
        therapistId,
        planId: plan.id,
        months: TRIAL_MONTHS,
        startedAt: now,
        currentPeriodEnd: new Date(now.getTime() + days * 24 * 60 * 60 * 1000),
        moduleAccess: [],
      },
    });
    await tx.profileTherapist.update({ where: { id: therapistId }, data: { allModulesAllowed: true, moduleAccess: [] } });
    return subscription;
  });
}
