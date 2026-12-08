// Custom plans (decided 2026-12-08): on the Plans page a therapist picks how
// many sessions, clients, AI reports and transcription minutes they want a
// month, and whether voice (text-to-speech) is included. The monthly price is
// worked out here from the admin's per-unit rates (billing.customPlan.*), never
// taken from the browser.
//
// The choice is saved as a Plan row with ownerTherapistId set: only that
// therapist sees it or can buy it, and it never appears in plan lists. Buying
// then goes through the normal paths (request + approval, or pay at once), so
// coupons, Cashfree and activation work unchanged. Custom plans include every
// therapy tool (toolQuota null).
//
// At purchase the price is worked out again: if the admin changed the rates
// since the plan was built, the purchase is refused and the therapist builds
// it again at the new price.
import { randomBytes } from 'crypto';
import type { Plan } from '.prisma/app-client';
import { appDb } from '@/lib/core/db';
import { getSettings } from '@/lib/core/settings';

export interface CustomPlanChoice {
  sessions: number;
  clients: number;
  aiReports: number;
  sttMinutes: number;
  tts: boolean;
}

export interface CustomPlanRates {
  base: number;
  session: number;
  client: number;
  aiReport: number;
  sttMinute: number;
  ttsMonthly: number;
}

/** The most of each a custom plan may include. */
export const CUSTOM_PLAN_MAX = { sessions: 500, clients: 500, aiReports: 1000, sttMinutes: 10_000 } as const;

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** Whether custom plans are on, and their rates (INR per month). */
export async function customPlanConfig(): Promise<{ enabled: boolean; rates: CustomPlanRates }> {
  const s = await getSettings();
  return {
    enabled: s['billing.customPlan.enabled'] === true,
    rates: {
      base: num(s['billing.customPlan.baseMonthlyInr']),
      session: num(s['billing.customPlan.sessionInr']),
      client: num(s['billing.customPlan.clientInr']),
      aiReport: num(s['billing.customPlan.aiReportInr']),
      sttMinute: num(s['billing.customPlan.sttMinuteInr']),
      ttsMonthly: num(s['billing.customPlan.ttsMonthlyInr']),
    },
  };
}

/** Reads a choice from a request body; returns an error message when invalid. */
export function parseCustomChoice(body: Record<string, unknown>): CustomPlanChoice | string {
  const out: Partial<CustomPlanChoice> = {};
  const fields = [
    ['sessions', 'Sessions a month'],
    ['clients', 'Clients'],
    ['aiReports', 'AI reports a month'],
    ['sttMinutes', 'Transcription minutes a month'],
  ] as const;
  for (const [key, label] of fields) {
    const n = body[key] === undefined || body[key] === '' ? 0 : Number(body[key]);
    if (!Number.isInteger(n) || n < 0 || n > CUSTOM_PLAN_MAX[key]) {
      return `${label} must be a whole number from 0 to ${CUSTOM_PLAN_MAX[key]}.`;
    }
    out[key] = n;
  }
  out.tts = body.tts === true;
  const c = out as CustomPlanChoice;
  if (c.sessions === 0 && c.clients === 0) return 'Choose at least one session or client for your plan.';
  return c;
}

/** Monthly price in whole rupees (rounded up). */
export function priceCustomPlan(rates: CustomPlanRates, c: CustomPlanChoice): number {
  return Math.ceil(
    rates.base +
      c.sessions * rates.session +
      c.clients * rates.client +
      c.aiReports * rates.aiReport +
      c.sttMinutes * rates.sttMinute +
      (c.tts ? rates.ttsMonthly : 0)
  );
}

/** The choice a custom plan row was built from. */
function choiceOf(plan: Plan): CustomPlanChoice {
  return {
    sessions: plan.maxSessionsPerMonth ?? 0,
    clients: plan.maxClients ?? 0,
    aiReports: plan.maxAiReportsPerMonth ?? 0,
    sttMinutes: plan.maxSttMinutesPerMonth ?? 0,
    tts: plan.ttsIncluded,
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Finds this therapist's custom plan with exactly this choice and price, or creates it. */
export async function getOrCreateCustomPlan(therapistId: string, c: CustomPlanChoice, priceMonthly: number): Promise<Plan> {
  const limits = {
    maxSessionsPerMonth: c.sessions,
    maxClients: c.clients,
    maxAiReportsPerMonth: c.aiReports,
    maxSttMinutesPerMonth: c.sttMinutes,
    ttsIncluded: c.tts,
  };
  const existing = await appDb.plan.findFirst({ where: { ownerTherapistId: therapistId, priceMonthly, isActive: true, ...limits } });
  if (existing) return existing;
  const summary = [
    plural(c.sessions, 'session', 'sessions'),
    plural(c.clients, 'client', 'clients'),
    plural(c.aiReports, 'AI report', 'AI reports'),
    `${c.sttMinutes} min`,
    ...(c.tts ? ['voice'] : []),
  ].join(' · ');
  return appDb.plan.create({
    data: {
      // Plan names are unique: the suffix keeps two therapists' identical choices apart.
      name: `Custom: ${summary} · ${randomBytes(3).toString('hex')}`,
      description: 'A plan you built for yourself.',
      priceMonthly,
      durationMonths: 1,
      toolQuota: null,
      isActive: true,
      sortOrder: 0,
      features: [],
      ownerTherapistId: therapistId,
      ...limits,
    },
  });
}

/**
 * For any purchase of `plan` by `therapistId`: null when it may go ahead, or
 * an error (with status) when the plan is someone else's custom plan, custom
 * plans are off, or the rates changed since it was built.
 */
export async function customPlanProblem(plan: Plan, therapistId: string): Promise<{ status: number; error: string } | null> {
  if (!plan.ownerTherapistId) return null;
  if (plan.ownerTherapistId !== therapistId) {
    return { status: 404, error: 'That plan is no longer available. Choose another plan on the Plans page.' };
  }
  const { enabled, rates } = await customPlanConfig();
  if (!enabled) return { status: 409, error: "Custom plans aren't available right now. Choose one of the plans on the Plans page." };
  if (priceCustomPlan(rates, choiceOf(plan)) !== plan.priceMonthly) {
    return { status: 409, error: 'Custom plan prices have changed. Build your plan again on the Plans page to see the new price.' };
  }
  return null;
}
