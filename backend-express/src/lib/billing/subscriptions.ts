// Shared subscription helpers used by the therapist, admin and payment routes.
import { reply, type Reply } from '@/lib/http/reply';
import type { Prisma, Subscription, Plan } from '.prisma/app-client';
import { appDb } from '@/lib/core/db';
import { ALL_MODULE_IDS } from '@/lib/modules/modules';

// Add whole months to a date (term length math). June 15 + 1mo -> July 15.
export function addMonths(date: Date, n: number): Date {
  const d = new Date(date);
  d.setMonth(d.getMonth() + n);
  return d;
}

export type SubscriptionWithPlan = Subscription & { plan: Plan };

// Keep only known tool ids and enforce the plan's tool quota
// (null = unlimited: every tool, so the selection is ignored).
export function cleanPlanModules(
  plan: Plan,
  modules: unknown
): { ok: true; modules: string[] } | { ok: false; error: string } {
  if (plan.toolQuota == null) return { ok: true, modules: [] };
  const cleaned = Array.isArray(modules)
    ? Array.from(new Set(modules.filter((m): m is string => ALL_MODULE_IDS.includes(m))))
    : [];
  if (cleaned.length === 0) return { ok: false, error: 'Please select at least one tool.' };
  if (cleaned.length > plan.toolQuota) {
    return { ok: false, error: `This plan allows up to ${plan.toolQuota} tools.` };
  }
  return { ok: true, modules: cleaned };
}

// Start a new term on `plan`: expire any active term, create the subscription
// and apply its tool access to the therapist (the in-session gate reads those).
// Run inside a transaction. Used by admin approval and by paid checkout.
export async function activatePlan(
  tx: Prisma.TransactionClient,
  opts: { therapistId: string; plan: Plan; months: number; modules: string[]; subscriptionId?: string }
) {
  const now = new Date();
  const unlimited = opts.plan.toolQuota == null;
  const grantedModules = unlimited ? [] : opts.modules;

  await tx.subscription.updateMany({
    where: { therapistId: opts.therapistId, status: 'ACTIVE' },
    data: { status: 'EXPIRED' },
  });

  const subscription = await tx.subscription.create({
    data: {
      ...(opts.subscriptionId ? { id: opts.subscriptionId } : {}),
      therapistId: opts.therapistId,
      planId: opts.plan.id,
      months: opts.months,
      startedAt: now,
      currentPeriodEnd: addMonths(now, opts.months),
      moduleAccess: grantedModules,
    },
  });

  await tx.profileTherapist.update({
    where: { id: opts.therapistId },
    data: { allModulesAllowed: unlimited, moduleAccess: grantedModules },
  });

  return { subscription, grantedModules };
}

// Pick the "current" subscription from a therapist's rows: the most recent
// ACTIVE term whose period has not ended. Absence ⇒ free tier.
export function resolveCurrent(
  subs: SubscriptionWithPlan[],
  now: Date = new Date()
): SubscriptionWithPlan | null {
  const active = subs
    .filter((s) => s.status === 'ACTIVE' && s.currentPeriodEnd.getTime() > now.getTime())
    .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
  return active[0] ?? null;
}

// True when the therapist (ProfileTherapist.id) has a term that is ACTIVE and
// not past its end date — the same rule as resolveCurrent.
export async function hasActivePlan(therapistId: string): Promise<boolean> {
  const sub = await appDb.subscription.findFirst({
    where: { therapistId, status: 'ACTIVE', currentPeriodEnd: { gt: new Date() } },
    select: { id: true },
  });
  return !!sub;
}

// Without an active plan a therapist can look around but not act. Call this in
// any therapist write route; it returns a 402 to send back, or null to go on.
// Pass the ProfileTherapist id, or the Firebase uid when that's all you have
// (a uid with no therapist profile is not gated). The frontend's apiFetch
// recognises code PLAN_REQUIRED and points the therapist to /plans.
export async function requireActivePlan(
  who: { therapistId: string } | { userId: string },
  /** What was refused, e.g. "add a client" — names the action in the message. */
  action?: string
): Promise<Reply | null> {
  let therapistId: string;
  if ('therapistId' in who) {
    therapistId = who.therapistId;
  } else {
    const t = await appDb.profileTherapist.findUnique({ where: { userId: who.userId }, select: { id: true } });
    if (!t) return null;
    therapistId = t.id;
  }
  if (await hasActivePlan(therapistId)) return null;
  return reply(
    {
      error: action
        ? `You don't have an active plan, so you can't ${action}. Choose a plan on the Plans page to continue.`
        : "You don't have an active plan, so you can't do this yet. Choose a plan on the Plans page to continue.",
      code: 'PLAN_REQUIRED',
    },
    402
  );
}

// Shape a subscription row for the client UI.
export function serializeSubscription(s: SubscriptionWithPlan | null) {
  if (!s) return null;
  return {
    id: s.id,
    planId: s.planId,
    planName: s.plan.name,
    priceMonthly: s.plan.priceMonthly,
    toolQuota: s.plan.toolQuota,
    status: s.status,
    months: s.months,
    startedAt: s.startedAt,
    currentPeriodEnd: s.currentPeriodEnd,
    renewedAt: s.renewedAt,
    renewalCount: s.renewalCount,
    renewed: s.renewalCount > 0,
    // A free trial (lib/billing/trial.ts): months is 0, the term ends after days.
    trial: s.months === 0,
    cancelledAt: s.cancelledAt,
    moduleAccess: s.moduleAccess,
  };
}

// ─── Expiry + access helpers (admin subscriptions page, daily cron) ─────────

// Tool access with no current term: the ProfileTherapist column defaults
// (every tool allowed, no explicit list).
export const FREE_TIER_ACCESS = { allModulesAllowed: true, moduleAccess: [] as string[] };

// Tool access granted by a term: unlimited plans allow everything.
export function termAccess(toolQuota: number | null, moduleAccess: string[]) {
  return toolQuota == null
    ? { allModulesAllowed: true, moduleAccess: [] as string[] }
    : { allModulesAllowed: false, moduleAccess };
}

// Calendar-day maths in India time (users are in IST; servers run in UTC).
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 864e5;
const istDay = (d: Date) => Math.floor((d.getTime() + IST_OFFSET_MS) / DAY_MS);

// Whole calendar days from `now` until `end` (0 = ends today, negative = past).
export function daysUntil(end: Date, now: Date = new Date()): number {
  return istDay(end) - istDay(now);
}

export const EXPIRING_SOON_DAYS = 7;

export type SubscriptionState = 'active' | 'expiring' | 'expired' | 'cancelled' | 'none';

// Admin-facing status for a therapist from their current + most recent term.
export function subscriptionState(
  current: { currentPeriodEnd: Date } | null,
  latest: { status: string } | null,
  now: Date = new Date()
): SubscriptionState {
  if (current) return daysUntil(current.currentPeriodEnd, now) <= EXPIRING_SOON_DAYS ? 'expiring' : 'active';
  if (!latest) return 'none';
  return latest.status === 'CANCELLED' ? 'cancelled' : 'expired';
}

// Validate the admin-written plan card bullets. undefined = not sent;
// a string = the error to show; else the cleaned list (empties dropped).
export const MAX_PLAN_FEATURES = 10;
export const MAX_PLAN_FEATURE_LENGTH = 120;
export function parseFeatures(raw: unknown): string[] | string | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return [];
  if (!Array.isArray(raw)) return 'features must be a list of text lines.';
  const list = raw.map((f) => String(f ?? '').trim()).filter(Boolean);
  if (list.length > MAX_PLAN_FEATURES) return `A plan can list at most ${MAX_PLAN_FEATURES} features.`;
  if (list.some((f) => f.length > MAX_PLAN_FEATURE_LENGTH)) {
    return `Each feature must be ${MAX_PLAN_FEATURE_LENGTH} characters or fewer.`;
  }
  return list;
}

// Plan usage limits (null = unlimited). See docx/PLANS.md.
export const PLAN_LIMIT_FIELDS = ['maxClients', 'maxSessionsPerMonth', 'maxAiReportsPerMonth', 'maxSttMinutesPerMonth'] as const;
export type PlanLimitField = (typeof PLAN_LIMIT_FIELDS)[number];
const PLAN_LIMIT_LABELS: Record<PlanLimitField, string> = {
  maxClients: 'Client limit',
  maxSessionsPerMonth: 'Sessions per month',
  maxAiReportsPerMonth: 'AI reports per month',
  maxSttMinutesPerMonth: 'Transcription minutes per month',
};

// Reads the limit fields present in a request body. Blank/null = unlimited.
// Returns the values to save, or an error message.
export function parsePlanLimits(body: Record<string, unknown>): Partial<Record<PlanLimitField, number | null>> | string {
  const out: Partial<Record<PlanLimitField, number | null>> = {};
  for (const field of PLAN_LIMIT_FIELDS) {
    const raw = body[field];
    if (raw === undefined) continue;
    if (raw === null || raw === '') {
      out[field] = null;
      continue;
    }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 100_000) {
      return `${PLAN_LIMIT_LABELS[field]} must be a whole number from 0 to 100000, or blank for unlimited.`;
    }
    out[field] = n;
  }
  return out;
}
