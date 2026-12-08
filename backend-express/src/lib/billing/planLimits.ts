// Monthly plan limits: Plan.maxClients, maxSessionsPerMonth,
// maxAiReportsPerMonth and maxSttMinutesPerMonth (null = unlimited, 0 = none),
// and Plan.ttsIncluded (voice on/off). See docx/PLANS.md.
//
// What happens at a limit (decided 2026-12-02): all three are hard limits.
//   clients      POST /api/clients and invite claims answer 402 PLAN_LIMIT_REACHED
//   sessions     POST /api/sessions and invite claims answer 402 PLAN_LIMIT_REACHED
//   AI reports   POST /api/session-report answers 402 PLAN_LIMIT_REACHED
//   STT minutes  GET /api/stt-token answers 402 PLAN_LIMIT_REACHED. Soft and
//                approximate: minutes count from a session's first
//                transcription token (Session.transcribedFrom) to its end, and
//                are checked only when a token is issued, so a session already
//                transcribing finishes.
// Existing clients and sessions keep working: only creating new ones stops.
//
// Months are calendar months in India Standard Time: allowances reset at
// 00:00 IST on the 1st.
//
// Active top-ups (lib/billing/topUps.ts) are added to the plan's limits here,
// so every check and admin view sees the same effective numbers. At a limit
// the 402 carries `canTopUp` when the therapist can buy more of it.
import { Prisma } from '@prisma/client';
import type { TopUpKind } from '.prisma/app-client';
import { appDb, prisma } from '@/lib/core/db';
import { reply, type Reply } from '@/lib/http/reply';
import { activeTopUpTotals, customTopUpRates, KIND_OF_LIMIT, noTopUps, topUpBlockedReason } from '@/lib/billing/topUps';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** 00:00 IST on the 1st of the current month, as a UTC instant. */
export function istMonthStart(now: Date = new Date()): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - IST_OFFSET_MS);
}

export interface PlanLimits {
  planName: string;
  /** Effective limits: the plan's own plus active top-ups (null = unlimited). */
  maxClients: number | null;
  maxSessionsPerMonth: number | null;
  maxAiReportsPerMonth: number | null;
  maxSttMinutesPerMonth: number | null;
  /** Voice (browser text-to-speech) in modules and translation. */
  ttsIncluded: boolean;
  /** What active top-ups added to each limit (already in the max* fields). */
  topUps: Record<TopUpKind, number>;
}

type PlanRow = {
  name: string;
  maxClients: number | null;
  maxSessionsPerMonth: number | null;
  maxAiReportsPerMonth: number | null;
  maxSttMinutesPerMonth: number | null;
  ttsIncluded: boolean;
};

function effective(plan: PlanRow, topUps: Record<TopUpKind, number> = noTopUps()): PlanLimits {
  // Unlimited stays unlimited; otherwise paid top-ups are added.
  const add = (max: number | null, n: number) => (max == null ? null : max + n);
  return {
    planName: plan.name,
    maxClients: add(plan.maxClients, topUps.CLIENTS),
    maxSessionsPerMonth: add(plan.maxSessionsPerMonth, topUps.SESSIONS),
    maxAiReportsPerMonth: add(plan.maxAiReportsPerMonth, topUps.AI_REPORTS),
    maxSttMinutesPerMonth: add(plan.maxSttMinutesPerMonth, topUps.STT_MINUTES),
    ttsIncluded: plan.ttsIncluded,
    topUps,
  };
}

/** The plan's own limits, before top-ups. */
export function ownLimits(l: PlanLimits): PlanLimits {
  const sub = (max: number | null, n: number) => (max == null ? null : max - n);
  return {
    planName: l.planName,
    maxClients: sub(l.maxClients, l.topUps.CLIENTS),
    maxSessionsPerMonth: sub(l.maxSessionsPerMonth, l.topUps.SESSIONS),
    maxAiReportsPerMonth: sub(l.maxAiReportsPerMonth, l.topUps.AI_REPORTS),
    maxSttMinutesPerMonth: sub(l.maxSttMinutesPerMonth, l.topUps.STT_MINUTES),
    ttsIncluded: l.ttsIncluded,
    topUps: noTopUps(),
  };
}

export interface PlanUsage {
  /** Distinct clients: added by the therapist or seen in one of their sessions. */
  clients: number;
  /** Sessions created this month, cancelled ones not counted. */
  sessions: number;
  /** AI session reports generated this month (a regeneration counts once). */
  aiReports: number;
  /** Live-transcription minutes this month, rounded up (see sttMinutesSql). */
  sttMinutes: number;
}

const LIMITS_SELECT = {
  name: true, maxClients: true, maxSessionsPerMonth: true, maxAiReportsPerMonth: true, maxSttMinutesPerMonth: true, ttsIncluded: true,
} as const;

// One session never counts for more than this many transcription minutes, so
// a session left open (never ended) can't use up the month on its own.
const MAX_STT_MINUTES_PER_SESSION = 240;

/** Transcription minutes per therapist since `monthStart`: from each session's
 *  first transcription token to its end (or now while it runs), capped. */
function sttMinutesSql(therapistIds: string[], monthStart: Date) {
  return prisma.$queryRaw<{ therapistId: string; minutes: number }[]>(Prisma.sql`
    SELECT "therapistId",
           coalesce(sum(LEAST(${MAX_STT_MINUTES_PER_SESSION}, GREATEST(0,
             EXTRACT(EPOCH FROM (COALESCE("endedAt", now()) - "transcribedFrom")) / 60))), 0)::float8 AS minutes
    FROM "Session"
    WHERE "therapistId" = ANY(${therapistIds}::text[]) AND "transcribedFrom" >= ${monthStart}
    GROUP BY 1`);
}

/** Limits of the therapist's active plan, or null without one. */
export async function currentPlanLimits(therapistId: string): Promise<PlanLimits | null> {
  // Independent reads: run them together (one round trip instead of two).
  const [sub, topUps] = await Promise.all([
    appDb.subscription.findFirst({
      where: { therapistId, status: 'ACTIVE', currentPeriodEnd: { gt: new Date() } },
      orderBy: { startedAt: 'desc' },
      select: { plan: { select: LIMITS_SELECT } },
    }),
    activeTopUpTotals([therapistId]),
  ]);
  if (!sub) return null;
  return effective(sub.plan, topUps.get(therapistId));
}

/** Active plan limits for many therapists at once (admin views). */
export async function planLimitsFor(therapistIds: string[]): Promise<Map<string, PlanLimits>> {
  const subs = await appDb.subscription.findMany({
    where: { therapistId: { in: therapistIds }, status: 'ACTIVE', currentPeriodEnd: { gt: new Date() } },
    orderBy: { startedAt: 'desc' },
    select: { therapistId: true, plan: { select: LIMITS_SELECT } },
  });
  const topUps = await activeTopUpTotals([...new Set(subs.map((s) => s.therapistId))]);
  const out = new Map<string, PlanLimits>();
  for (const s of subs) {
    if (out.has(s.therapistId)) continue;
    out.set(s.therapistId, effective(s.plan, topUps.get(s.therapistId)));
  }
  return out;
}

/** This month's usage for many therapists at once; missing ids used nothing. */
export async function planUsageFor(therapistIds: string[], monthStart: Date = istMonthStart()): Promise<Map<string, PlanUsage>> {
  const out = new Map<string, PlanUsage>(therapistIds.map((id) => [id, { clients: 0, sessions: 0, aiReports: 0, sttMinutes: 0 }]));
  if (therapistIds.length === 0) return out;
  const [clients, sessions, reports, stt] = await Promise.all([
    prisma.$queryRaw<{ therapistId: string; n: number }[]>(Prisma.sql`
      SELECT "therapistId", count(DISTINCT "clientId")::int AS n FROM (
        SELECT "therapistId", "clientId" FROM "Session" WHERE "therapistId" IN (${Prisma.join(therapistIds)})
        UNION SELECT "therapistId", id AS "clientId" FROM "ProfileClient" WHERE "therapistId" IN (${Prisma.join(therapistIds)})
      ) c GROUP BY 1`),
    prisma.session.groupBy({
      by: ['therapistId'],
      where: { therapistId: { in: therapistIds }, createdAt: { gte: monthStart }, status: { not: 'CANCELLED' } },
      _count: { _all: true },
    }),
    prisma.sessionReport.groupBy({
      by: ['therapistId'],
      where: { therapistId: { in: therapistIds }, generatedAt: { gte: monthStart } },
      _count: { _all: true },
    }),
    sttMinutesSql(therapistIds, monthStart),
  ]);
  for (const r of clients) { const u = out.get(r.therapistId); if (u) u.clients = r.n; }
  for (const r of sessions) { const u = out.get(r.therapistId); if (u) u.sessions = r._count._all; }
  for (const r of reports) { const u = out.get(r.therapistId); if (u) u.aiReports = r._count._all; }
  for (const r of stt) { const u = out.get(r.therapistId); if (u) u.sttMinutes = Math.ceil(Number(r.minutes) || 0); }
  return out;
}

export async function planUsage(therapistId: string): Promise<PlanUsage> {
  return (await planUsageFor([therapistId])).get(therapistId)!;
}

export type CountedLimit = 'clients' | 'sessions'

/** One therapist's usage of one limit, counted the same way as planUsageFor. */
async function countUsage(therapistId: string, kind: CountedLimit): Promise<number> {
  if (kind === 'sessions') {
    return prisma.session.count({
      where: { therapistId, createdAt: { gte: istMonthStart() }, status: { not: 'CANCELLED' } },
    })
  }
  const [row] = await prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(DISTINCT "clientId")::int AS n FROM (
      SELECT "clientId" FROM "Session" WHERE "therapistId" = ${therapistId}
      UNION SELECT id AS "clientId" FROM "ProfileClient" WHERE "therapistId" = ${therapistId}
    ) c`)
  return row?.n ?? 0
}

/**
 * Hard limit for clients and sessions: call BEFORE creating one. Returns a
 * 402 PLAN_LIMIT_REACHED to send back when the therapist's plan has no room
 * for one more, or null to go on. `forPatient` words the message for the
 * client who opened an invite link instead of the therapist.
 */
export async function requirePlanQuota(
  therapistId: string,
  kind: CountedLimit,
  opts: { forPatient?: boolean } = {}
): Promise<Reply | null> {
  const limits = await currentPlanLimits(therapistId)
  const max = kind === 'clients' ? limits?.maxClients : limits?.maxSessionsPerMonth
  if (!limits || max == null) return null
  // Only the count being checked (planUsage would also run the other two).
  const used = await countUsage(therapistId, kind)
  if (used < max) return null
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
  const canTopUp = !opts.forPatient && (await topUpAvailable(limits, KIND_OF_LIMIT[kind]))
  const more = canTopUp ? 'buy extra ' + (kind === 'clients' ? 'clients' : 'sessions') + ' or upgrade on the Plans page' : 'upgrade on the Plans page'
  const error = opts.forPatient
    ? "Your therapist can't add new sessions on STAAD right now. Please contact them directly."
    : kind === 'clients'
      ? max === 0
        ? `Your ${limits.planName} plan doesn't include adding clients. Upgrade on the Plans page to add one.`
        : `You've reached your ${limits.planName} plan's limit of ${plural(max, 'client')}. To add another client, ${more}.`
      : max === 0
        ? `Your ${limits.planName} plan doesn't include sessions. Upgrade on the Plans page to book one.`
        : `You've used all ${plural(max, 'session')} in your ${limits.planName} plan this month. They reset on the 1st; to add more now, ${more}.`
  return reply({ error, code: 'PLAN_LIMIT_REACHED', limit: kind, used, max, canTopUp }, 402)
}

/** True when the therapist can buy a top-up of `kind` now: the plan allows it
 *  and a pack is on sale or a custom amount is offered. */
async function topUpAvailable(limits: PlanLimits, kind: TopUpKind): Promise<boolean> {
  if (topUpBlockedReason(ownLimits(limits), kind)) return false
  const [packs, rates] = await Promise.all([appDb.topUpPack.count({ where: { kind, isActive: true } }), customTopUpRates()])
  return packs > 0 || rates[kind] > 0
}

/**
 * Soft limit for live transcription: call before issuing an STT token.
 * Returns a 402 PLAN_LIMIT_REACHED to send back, or null to go on.
 */
export async function requireSttQuota(therapistId: string): Promise<Reply | null> {
  const limits = await currentPlanLimits(therapistId)
  const max = limits?.maxSttMinutesPerMonth
  if (!limits || max == null) return null
  const [row] = await sttMinutesSql([therapistId], istMonthStart())
  const used = Math.ceil(Number(row?.minutes) || 0)
  if (used < max) return null
  const canTopUp = await topUpAvailable(limits, 'STT_MINUTES')
  return reply(
    {
      error:
        max === 0
          ? `Your ${limits.planName} plan doesn't include live transcription. Upgrade on the Plans page to use it.`
          : `You've used all ${max} transcription minutes in your ${limits.planName} plan this month. They reset on the 1st; to get more now, ${canTopUp ? 'buy extra transcription minutes or upgrade on the Plans page' : 'upgrade on the Plans page'}.`,
      code: 'PLAN_LIMIT_REACHED',
      limit: 'sttMinutes',
      used,
      max,
      canTopUp,
    },
    402
  )
}

/**
 * Hard limit for AI session reports. Returns a 402 PLAN_LIMIT_REACHED to send
 * back, or null to go on. Regenerating a report already generated this month
 * doesn't use another one.
 */
export async function requireAiReportQuota(therapistId: string, sessionId: string): Promise<Reply | null> {
  const limits = await currentPlanLimits(therapistId);
  const max = limits?.maxAiReportsPerMonth;
  if (!limits || max == null) return null;
  const monthStart = istMonthStart();
  const [existing, used] = await Promise.all([
    prisma.sessionReport.findUnique({ where: { sessionId }, select: { generatedAt: true } }),
    prisma.sessionReport.count({ where: { therapistId, generatedAt: { gte: monthStart } } }),
  ]);
  if (existing && existing.generatedAt >= monthStart) return null;
  if (used < max) return null;
  const canTopUp = await topUpAvailable(limits, 'AI_REPORTS');
  return reply(
    {
      error:
        max === 0
          ? `Your ${limits.planName} plan doesn't include AI session reports. Upgrade on the Plans page to use them. You can still write your own notes.`
          : `You've used all ${max} AI session reports in your ${limits.planName} plan this month. They reset on the 1st; to get more now, ${canTopUp ? 'buy extra AI reports or upgrade on the Plans page' : 'upgrade on the Plans page'}. You can still write your own notes.`,
      code: 'PLAN_LIMIT_REACHED',
      limit: 'aiReports',
      used,
      max,
      canTopUp,
    },
    402
  );
}
