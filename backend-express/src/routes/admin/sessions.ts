import { Router } from 'express';
import { Prisma, type SessionStatus } from '@prisma/client';
import { prisma, appDb } from '@/lib/core/db';
import { requireAdmin } from '@/lib/http/apiAuth';
import { audit } from '@/lib/admin/audit';
import { can } from '@/lib/admin/adminRoles';
import { daysAgo, listParams } from '@/lib/admin/adminList';
import { therapistsById } from '@/lib/core/links';
import { errorResponse } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';
import { currentPlanLimits, planUsage } from '@/lib/billing/planLimits';

export const router = Router();

// ---- /api/admin/sessions -------------------------------------------------------

const STATUSES: SessionStatus[] = ['SCHEDULED', 'ACTIVE', 'COMPLETED', 'CANCELLED'];

// Client names are PHI: the monitor only ever shows initials ("A. K.").
const mask = (c?: { firstName: string; lastName: string } | null) =>
  c ? [c.firstName, c.lastName].map((n) => (n?.trim() ? `${n.trim()[0].toUpperCase()}.` : '')).filter(Boolean).join(' ') || '—' : '—';

const therapistName = (t?: { firstName: string; lastName: string } | null) => (t ? `${t.firstName} ${t.lastName}`.trim() : '—');

const minutesBetween = (a: Date, b: Date) => Math.max(0, Math.round((b.getTime() - a.getTime()) / 60000));

// The professional picked in the "All sessions" filter: who they are, their
// plan and this month's use of it, and their all-time sessions and AI use.
async function therapistSummary(therapistId: string) {
  const t = await appDb.profileTherapist.findUnique({
    where: { id: therapistId },
    select: { id: true, userId: true, firstName: true, lastName: true, specialty: true, phoneNumber: true, createdAt: true, trackUsage: true },
  });
  if (!t) return null;
  const [user, sub, limits, month, byStatus, aiReports, aiAnalyses, lastSession] = await Promise.all([
    prisma.user.findUnique({ where: { id: t.userId }, select: { email: true, status: true, lastSeenAt: true } }),
    appDb.subscription.findFirst({
      where: { therapistId, status: 'ACTIVE', currentPeriodEnd: { gt: new Date() } },
      orderBy: { startedAt: 'desc' },
      select: { currentPeriodEnd: true },
    }),
    currentPlanLimits(therapistId),
    planUsage(therapistId),
    prisma.session.groupBy({ by: ['status'], where: { therapistId }, _count: { _all: true } }),
    prisma.sessionReport.count({ where: { therapistId } }),
    appDb.usageEvent.aggregate({ where: { therapistId, type: 'AI_ANALYSIS' }, _sum: { count: true } }),
    prisma.session.findFirst({ where: { therapistId, startedAt: { not: null } }, orderBy: { startedAt: 'desc' }, select: { startedAt: true } }),
  ]);
  const count = (st: SessionStatus) => byStatus.find((b) => b.status === st)?._count._all ?? 0;
  return {
    id: t.id,
    name: therapistName(t),
    email: user?.email ?? null,
    phone: t.phoneNumber,
    specialty: t.specialty,
    accountStatus: user?.status ?? null,
    joinedAt: t.createdAt,
    lastSeenAt: user?.lastSeenAt ?? null,
    trackUsage: t.trackUsage,
    plan: limits ? { name: limits.planName, renewsAt: sub?.currentPeriodEnd ?? null } : null,
    thisMonth: {
      clients: { used: month.clients, max: limits?.maxClients ?? null },
      sessions: { used: month.sessions, max: limits?.maxSessionsPerMonth ?? null },
      aiReports: { used: month.aiReports, max: limits?.maxAiReportsPerMonth ?? null },
    },
    allTime: {
      clients: month.clients,
      sessions: byStatus.reduce((n, b) => n + b._count._all, 0),
      completed: count('COMPLETED'),
      cancelled: count('CANCELLED'),
      aiReports,
      aiAnalyses: aiAnalyses._sum.count ?? 0,
      lastSessionAt: lastSession?.startedAt ?? null,
    },
  };
}

// GET /api/admin/sessions?view=live|all|risk
//   live — sessions in progress right now
//   all  — paginated sessions of every professional (status, therapist, ai, from/to,
//          sort scheduledAt|duration) with each one's AI use, + stats for the range,
//          + `therapist` (a summary) when one professional is picked
//   risk — AI risk flags (?state=open|acknowledged)
router.get('/admin/sessions', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'people.read');
    if (!auth.ok) return send(res, auth.response);

    const { sp, page, pageSize, skip, take, sort, dir, from, to } = listParams(req, {
      sortable: ['scheduledAt', 'duration'],
      defaultSort: 'scheduledAt',
    });
    const view = sp.get('view') || 'all';
    const now = new Date();

    if (view === 'live') {
      const live = await prisma.session.findMany({
        where: { status: 'ACTIVE' },
        orderBy: { startedAt: 'asc' },
        take: 200,
        include: {
          client: { select: { firstName: true, lastName: true } },
        },
      });
      const liveTherapists = await therapistsById(live.map((s) => s.therapistId), { firstName: true, lastName: true });
      return res.json({
        sessions: live.map((s) => ({
          id: s.id,
          therapistId: s.therapistId,
          therapist: therapistName(liveTherapists.get(s.therapistId)),
          client: mask(s.client),
          scheduledAt: s.scheduledAt,
          startedAt: s.startedAt,
          minutes: minutesBetween(s.startedAt ?? s.scheduledAt, now),
        })),
        total: live.length,
        generatedAt: now,
      });
    }

    if (view === 'risk') {
      const state = sp.get('state');
      const where: Prisma.RiskFlagWhereInput =
        state === 'open' ? { acknowledgedAt: null } : state === 'acknowledged' ? { acknowledgedAt: { not: null } } : {};
      const [flags, total, open] = await Promise.all([
        prisma.riskFlag.findMany({
          where,
          // Open flags first (NULL acknowledgedAt sorts first descending), newest first.
          orderBy: [{ acknowledgedAt: { sort: 'desc', nulls: 'first' } }, { raisedAt: 'desc' }],
          skip,
          take,
        }),
        prisma.riskFlag.count({ where }),
        prisma.riskFlag.count({ where: { acknowledgedAt: null } }),
      ]);
      const sessionIds = Array.from(new Set(flags.map((f) => f.sessionId)));
      const ackUids = Array.from(new Set(flags.map((f) => f.acknowledgedBy).filter(Boolean) as string[]));
      const [sessions, ackUsers] = await Promise.all([
        prisma.session.findMany({
          where: { id: { in: sessionIds } },
          select: { id: true, scheduledAt: true, startedAt: true, therapistId: true },
        }),
        prisma.user.findMany({ where: { id: { in: ackUids } }, select: { id: true, email: true } }),
      ]);
      const flagTherapists = await therapistsById(sessions.map((s) => s.therapistId), { firstName: true, lastName: true });
      const byId = new Map(sessions.map((s) => [s.id, s]));
      const emails = new Map(ackUsers.map((u) => [u.id, u.email]));
      // `detail` is the AI's clinical risk text from the session and `note`
      // the reviewing admin's: patient data, so only for roles with phi.read,
      // and each reveal is audited like the other PHI views.
      const showPhi = can(auth.adminRole, 'phi.read');
      if (showPhi && flags.length) {
        await audit(req, auth, 'phi.reveal', { type: 'RiskFlag' }, { after: { scope: 'sessions.risk', ids: flags.map((f) => f.id) } });
      }
      return res.json({
        flags: flags.map((f) => {
          const s = byId.get(f.sessionId);
          return {
            ...f,
            detail: showPhi ? f.detail : null,
            note: showPhi ? f.note : null,
            sessionDate: s?.startedAt ?? s?.scheduledAt ?? null,
            therapistId: s?.therapistId ?? f.therapistId,
            therapist: therapistName(s && flagTherapists.get(s.therapistId)),
            acknowledgedByEmail: f.acknowledgedBy ? emails.get(f.acknowledgedBy) ?? null : null,
          };
        }),
        total,
        open,
        page,
        pageSize,
      });
    }

    // view=all
    const status = sp.get('status') as SessionStatus | null;
    const therapistId = sp.get('therapist');
    // ai=report: sessions with an AI report; ai=none: sessions without one.
    const ai = sp.get('ai');
    const rangeFrom = from ?? daysAgo(30);
    const rangeTo = to ?? now;
    const where: Prisma.SessionWhereInput = {
      scheduledAt: { gte: rangeFrom, lte: rangeTo },
      ...(therapistId ? { therapistId } : {}),
    };
    const listWhere: Prisma.SessionWhereInput = {
      ...where,
      ...(status === ('NO_SHOW' as string)
        ? { status: 'SCHEDULED', startedAt: null, scheduledAt: { gte: rangeFrom, lte: rangeTo < now ? rangeTo : now } }
        : status && STATUSES.includes(status)
          ? { status }
          : {}),
      ...(ai === 'report' ? { report: { isNot: null } } : ai === 'none' ? { report: null } : {}),
    };

    const include = {
      client: { select: { firstName: true, lastName: true } },
    } as const;

    let rows: Prisma.SessionGetPayload<{ include: typeof include }>[];
    let total: number;
    if (sort === 'duration') {
      // Duration is computed (endedAt - startedAt, or until now while ACTIVE),
      // so it is sorted here from the few columns it needs, then only the
      // page's rows are loaded. (No id list goes back into SQL, so a large
      // range can't hit Postgres's parameter limit.)
      const all = await prisma.session.findMany({
        where: listWhere,
        select: { id: true, status: true, scheduledAt: true, startedAt: true, endedAt: true },
      });
      total = all.length;
      const nowMs = now.getTime();
      const length = (r: (typeof all)[number]) => {
        const end = r.endedAt?.getTime() ?? (r.status === 'ACTIVE' ? nowMs : null);
        return r.startedAt && end !== null ? end - r.startedAt.getTime() : null;
      };
      const sign = dir === 'asc' ? 1 : -1;
      const keyed = all.map((r) => ({ id: r.id, len: length(r), at: r.scheduledAt.getTime() }));
      keyed.sort((a, b) => {
        // Unknown lengths last either way (NULLS LAST), then newest scheduled first.
        if (a.len === null || b.len === null) return a.len === b.len ? b.at - a.at : a.len === null ? 1 : -1;
        return (a.len - b.len) * sign || b.at - a.at;
      });
      const pageIds = keyed.slice(skip, skip + take).map((k) => k.id);
      const found = pageIds.length ? await prisma.session.findMany({ where: { id: { in: pageIds } }, include }) : [];
      const byId = new Map(found.map((r) => [r.id, r]));
      rows = pageIds.map((id) => byId.get(id)!).filter(Boolean);
    } else {
      [rows, total] = await Promise.all([
        prisma.session.findMany({ where: listWhere, orderBy: { scheduledAt: dir }, skip, take, include }),
        prisma.session.count({ where: listWhere }),
      ]);
    }

    const [byStatus, noShow, avg, flagged, therapists, rowTherapists] = await Promise.all([
      prisma.session.groupBy({ by: ['status'], where, _count: { _all: true } }),
      prisma.session.count({ where: { ...where, status: 'SCHEDULED', startedAt: null, scheduledAt: { gte: rangeFrom, lt: rangeTo < now ? rangeTo : now } } }),
      prisma.$queryRaw<{ avg: number | null }[]>(Prisma.sql`
        SELECT avg(extract(epoch FROM ("endedAt" - "startedAt")) / 60)::float AS avg
        FROM "Session"
        WHERE status = 'COMPLETED' AND "startedAt" IS NOT NULL AND "endedAt" IS NOT NULL
          AND "scheduledAt" >= ${rangeFrom} AND "scheduledAt" <= ${rangeTo}
          ${therapistId ? Prisma.sql`AND "therapistId" = ${therapistId}` : Prisma.empty}`),
      prisma.riskFlag.findMany({ where: { sessionId: { in: rows.map((r) => r.id) } }, select: { sessionId: true } }),
      // Options for the therapist filter.
      appDb.profileTherapist.findMany({ select: { id: true, firstName: true, lastName: true }, orderBy: { firstName: 'asc' }, take: 500 }),
      therapistsById(rows.map((r) => r.therapistId), { firstName: true, lastName: true }),
    ]);

    // AI use, per listed session and for the whole range. Reports come from the
    // SessionReport table; analyses, transcription and module launches from
    // usage events (recorded for professionals with usage tracking on).
    const rowIds = rows.map((r) => r.id);
    // Usage events live in the other database, so the range's session ids go
    // across as one array parameter (not one parameter per id), and the
    // totals per type, with how many sessions had each, come back in one query.
    const rangeEventsP = prisma.session
      .findMany({ where, select: { id: true } })
      .then((r) => r.map((x) => x.id))
      .then((ids) =>
        ids.length
          ? appDb.$queryRaw<{ type: string; n: number; sessions: number }[]>`
              SELECT type::text AS type, coalesce(sum(count), 0)::int AS n, count(DISTINCT "sessionId")::int AS sessions
              FROM "UsageEvent" WHERE "sessionId" = ANY(${ids}::text[]) GROUP BY 1`
          : []
      );
    const [rowReports, rowEvents, rangeReports, rangeEvents, picked] = await Promise.all([
      prisma.sessionReport.findMany({ where: { sessionId: { in: rowIds } }, select: { sessionId: true } }),
      appDb.usageEvent.groupBy({ by: ['sessionId', 'type'], where: { sessionId: { in: rowIds } }, _sum: { count: true } }),
      prisma.sessionReport.count({ where: { session: where } }),
      rangeEventsP,
      therapistId ? therapistSummary(therapistId) : Promise.resolve(null),
    ]);
    const reportedIds = new Set(rowReports.map((r) => r.sessionId));
    const rowUse = new Map<string, { aiAnalyses: number; transcriptSegments: number; moduleLaunches: number }>();
    for (const e of rowEvents) {
      if (!e.sessionId) continue;
      const u = rowUse.get(e.sessionId) ?? { aiAnalyses: 0, transcriptSegments: 0, moduleLaunches: 0 };
      const n = e._sum.count ?? 0;
      if (e.type === 'AI_ANALYSIS') u.aiAnalyses += n;
      else if (e.type === 'TRANSCRIPTION') u.transcriptSegments += n;
      else if (e.type === 'MODULE_LAUNCH') u.moduleLaunches += n;
      rowUse.set(e.sessionId, u);
    }
    const rangeSum = (type: string) => rangeEvents.find((e) => e.type === type)?.n ?? 0;
    const count = (s: SessionStatus) => byStatus.find((b) => b.status === s)?._count._all ?? 0;
    const totalInRange = byStatus.reduce((n, b) => n + b._count._all, 0);
    const completed = count('COMPLETED');
    const cancelled = count('CANCELLED');
    // Rates are out of sessions that were due in the range (not still upcoming).
    const due = completed + cancelled + noShow + count('ACTIVE');
    const flaggedIds = new Set(flagged.map((f) => f.sessionId));

    return res.json({
      sessions: rows.map((s) => ({
        id: s.id,
        status: s.status,
        noShow: s.status === 'SCHEDULED' && !s.startedAt && s.scheduledAt < now,
        scheduledAt: s.scheduledAt,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        minutes: s.startedAt ? minutesBetween(s.startedAt, s.endedAt ?? (s.status === 'ACTIVE' ? now : s.startedAt)) : null,
        therapistId: s.therapistId,
        therapist: therapistName(rowTherapists.get(s.therapistId)),
        client: mask(s.client),
        riskFlag: flaggedIds.has(s.id),
        aiReport: reportedIds.has(s.id),
        ...(rowUse.get(s.id) ?? { aiAnalyses: 0, transcriptSegments: 0, moduleLaunches: 0 }),
      })),
      total,
      page,
      pageSize,
      therapists: therapists.map((t) => ({ id: t.id, name: therapistName(t) })),
      therapist: picked,
      stats: {
        from: rangeFrom,
        to: rangeTo,
        total: totalInRange,
        completed,
        cancelled,
        noShow,
        scheduled: count('SCHEDULED') - noShow,
        active: count('ACTIVE'),
        avgMinutes: avg[0]?.avg != null ? Math.round(avg[0].avg * 10) / 10 : null,
        cancellationRate: due ? cancelled / due : null,
        noShowRate: due ? noShow / due : null,
        aiReports: rangeReports,
        aiAnalyses: rangeSum('AI_ANALYSIS'),
        transcribedSessions: rangeEvents.find((e) => e.type === 'TRANSCRIPTION')?.sessions ?? 0,
        moduleLaunches: rangeSum('MODULE_LAUNCH'),
      },
    });
  } catch (e: any) {
    return send(res, errorResponse(e, 'GET /api/admin/sessions failed', "We couldn't load sessions. Please try again."));
  }
}));
