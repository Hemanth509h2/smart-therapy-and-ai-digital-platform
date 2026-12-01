import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma, appDb } from '@/lib/core/db';
import { requireAdmin } from '@/lib/http/apiAuth';
import { ALL_MODULE_IDS } from '@/lib/modules/modules';
import { normalizePhoneNumber } from '@/lib/core/phone';
import { errorResponse } from '@/lib/http/apiError';
import { usersById } from '@/lib/core/links';
import { handle, send } from '@/lib/http/reply';

export const router = Router();

// ---- /api/admin/overview -------------------------------------------------------

// A malformed stored number must not break the whole overview.
function toE164(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return normalizePhoneNumber(raw);
  } catch {
    return null;
  }
}

// GET /api/admin/overview — per-therapist resource usage for the admin dashboard.
router.get('/admin/overview', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'people.read');
    if (!auth.ok) return send(res, auth.response);
    const therapists = await appDb.profileTherapist.findMany({
      orderBy: { createdAt: 'asc' },
    });

    // One grouped query per metric for all professionals (not six per
    // professional), and no session rows loaded: counts, sums and maxima are
    // computed in the database. Every professional is listed, so the queries
    // aren't filtered by id (rows of removed professionals are just unused).
    const [users, sessionsByStatus, sessionTotals, invites, docs, usage, moduleUsage] = await Promise.all([
      usersById(therapists.map((t) => t.userId), { email: true }),
      prisma.session.groupBy({
        by: ['therapistId', 'status'],
        _count: { _all: true },
        _max: { updatedAt: true },
      }),
      // Distinct clients and call minutes (ended minus started, never negative).
      prisma.$queryRaw<{ therapistId: string; clients: number; minutes: number }[]>(Prisma.sql`
            SELECT "therapistId",
                   COUNT(DISTINCT "clientId")::int AS clients,
                   COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM ("endedAt" - "startedAt")) / 60))
                     FILTER (WHERE "startedAt" IS NOT NULL AND "endedAt" IS NOT NULL), 0)::float8 AS minutes
            FROM "Session"
            GROUP BY "therapistId"`),
      prisma.invite.groupBy({ by: ['therapistId', 'status'], _count: { _all: true } }),
      prisma.documentChunk.groupBy({ by: ['therapistId'], _count: { _all: true } }),
      appDb.usageEvent.groupBy({ by: ['therapistId', 'type'], _sum: { count: true } }),
      appDb.usageEvent.groupBy({
        by: ['therapistId', 'label'],
        where: { type: 'MODULE_LAUNCH' },
        _sum: { count: true },
      }),
    ]);

    const statsFor = <T extends { therapistId: string }>(rows: T[]) => {
      const map = new Map<string, T[]>();
      for (const r of rows) {
        const list = map.get(r.therapistId);
        if (list) list.push(r);
        else map.set(r.therapistId, [r]);
      }
      return (id: string) => map.get(id) ?? [];
    };
    const sessionRows = statsFor(sessionsByStatus);
    const totalsRows = statsFor(sessionTotals);
    const inviteRows = statsFor(invites);
    const docRows = statsFor(docs);
    const usageRows = statsFor(usage);
    const moduleRows = statsFor(moduleUsage);

    const rows = therapists.map((t) => {
      const byStatus = sessionRows(t.id);
      const countOf = (status: string) => byStatus.find((s) => s.status === status)?._count._all ?? 0;
      const total = byStatus.reduce((n, s) => n + s._count._all, 0);
      const active = countOf('ACTIVE');
      const completed = countOf('COMPLETED');
      const scheduled = countOf('SCHEDULED');
      let lastActive: Date | null = null;
      for (const s of byStatus) {
        if (s._max.updatedAt && (!lastActive || s._max.updatedAt > lastActive)) lastActive = s._max.updatedAt;
      }
      const totals = totalsRows(t.id)[0];
      const totalMinutes = Number(totals?.minutes ?? 0);

      const usageByType = (type: string) =>
        usageRows(t.id).find((u) => u.type === type)?._sum.count ?? 0;

      const inv = inviteRows(t.id);
      const invitesPending = inv.find((i) => i.status === 'PENDING')?._count._all ?? 0;
      const invitesClaimed = inv.find((i) => i.status === 'CLAIMED')?._count._all ?? 0;

      const topModules = moduleRows(t.id)
        .map((m) => ({ id: m.label ?? 'unknown', count: m._sum.count ?? 0 }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 5);
      const docCount = docRows(t.id)[0]?._count._all ?? 0;

      return {
        id: t.id,
        userId: t.userId,
        name: `${t.firstName} ${t.lastName}`.trim(),
        firstName: t.firstName,
        lastName: t.lastName,
        phoneNumber: toE164(t.phoneNumber),
        email: users.get(t.userId)?.email ?? '',
        specialty: t.specialty,
        clients: totals?.clients ?? 0,
        sessions: { total, active, completed, scheduled },
        totalMinutes: Math.round(totalMinutes),
        invites: { pending: invitesPending, claimed: invitesClaimed },
        documents: docCount,
        ai: {
          analyses: usageByType('AI_ANALYSIS'),
          transcriptLines: usageByType('TRANSCRIPTION'),
          moduleLaunches: usageByType('MODULE_LAUNCH'),
        },
        topModules,
        access: {
          allModulesAllowed: t.allModulesAllowed,
          moduleAccess: t.moduleAccess,
          allowedCount: t.allModulesAllowed ? ALL_MODULE_IDS.length : t.moduleAccess.length,
          totalModules: ALL_MODULE_IDS.length,
        },
        lastActive,
      };
    });

    return res.json({ therapists: rows });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin overview error'));
  }
}));
