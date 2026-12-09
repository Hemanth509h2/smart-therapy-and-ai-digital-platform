import { Router } from 'express';
import { appDb } from '@/lib/core/db';
import { requireAdmin, requireRecentLogin } from '@/lib/http/apiAuth';
import { audit } from '@/lib/admin/audit';
import { parseFeatures, parsePlanLimits } from '@/lib/billing/subscriptions';
import { errorResponse } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';

export const router = Router();

// Therapist-specific plans: body.ownerTherapistId is a ProfileTherapist id
// (only that professional sees and can buy the plan) or null/'' for the
// catalog. Returns the value to store, undefined when the body leaves it out,
// or an error message.
async function parseOwner(body: any): Promise<string | null | undefined | { error: string }> {
  if (body.ownerTherapistId === undefined) return undefined;
  const id = body.ownerTherapistId === null ? '' : String(body.ownerTherapistId).trim();
  if (!id) return null;
  const t = await appDb.profileTherapist.findUnique({ where: { id }, select: { id: true } });
  return t ? t.id : { error: "We couldn't find that professional. Their account may have been removed." };
}

// ---- /api/admin/plans ----------------------------------------------------------

// GET /api/admin/plans — list all plans (active + inactive) for catalog mgmt,
// each with subscriberCount (current active terms), requestCount (all plan
// requests ever) and pendingRequestCount. A therapist-specific plan also
// carries owner: { id, name } (the professional it's for).
router.get('/admin/plans', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.read');
    if (!auth.ok) return send(res, auth.response);
    const now = new Date();
    const [plans, subs, reqs, pending] = await Promise.all([
      appDb.plan.findMany({ where: { deletedAt: null }, orderBy: [{ sortOrder: 'asc' }, { priceMonthly: 'asc' }] }),
      appDb.subscription.groupBy({
        by: ['planId'],
        where: { status: 'ACTIVE', currentPeriodEnd: { gt: now } },
        _count: { _all: true },
      }),
      appDb.subscriptionRequest.groupBy({ by: ['planId'], _count: { _all: true } }),
      appDb.subscriptionRequest.groupBy({ by: ['planId'], where: { status: 'PENDING' }, _count: { _all: true } }),
    ]);
    const count = (rows: { planId: string; _count: { _all: number } }[], id: string) =>
      rows.find((r) => r.planId === id)?._count._all ?? 0;
    const ownerIds = [...new Set(plans.map((p) => p.ownerTherapistId).filter((id): id is string => !!id))];
    const owners = ownerIds.length
      ? await appDb.profileTherapist.findMany({ where: { id: { in: ownerIds } }, select: { id: true, firstName: true, lastName: true } })
      : [];
    const ownerName = new Map(owners.map((t) => [t.id, [t.firstName, t.lastName].filter(Boolean).join(' ') || 'Unnamed professional']));

    return res.json({
      plans: plans.map((p) => ({
        ...p,
        subscriberCount: count(subs, p.id),
        requestCount: count(reqs, p.id),
        pendingRequestCount: count(pending, p.id),
        owner: p.ownerTherapistId
          ? { id: p.ownerTherapistId, name: ownerName.get(p.ownerTherapistId) ?? 'Removed professional' }
          : null,
      })),
    });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin plans GET error'));
  }
}));

// POST /api/admin/plans — create a plan.
// Body: { name, description?, priceMonthly?, durationMonths?, toolQuota?, sortOrder?, features?,
//         maxClients?, maxSessionsPerMonth?, maxAiReportsPerMonth?, maxSttMinutesPerMonth?, ttsIncluded?,
//         ownerTherapistId? }
// toolQuota / limits null or empty ⇒ unlimited. features: up to 10 card bullets.
// ownerTherapistId: make the plan for that one professional (see parseOwner).
router.post('/admin/plans', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.write');
    if (!auth.ok) return send(res, auth.response);
    const body = req.body;
    const name = String(body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Enter a name for the plan.' });

    const features = parseFeatures(body.features);
    if (typeof features === 'string') return res.status(400).json({ error: features });

    const limits = parsePlanLimits(body);
    if (typeof limits === 'string') return res.status(400).json({ error: limits });

    const owner = await parseOwner(body);
    if (owner && typeof owner === 'object') return res.status(404).json({ error: owner.error });

    const quotaRaw = body.toolQuota;
    const toolQuota =
      quotaRaw === null || quotaRaw === '' || quotaRaw === undefined
        ? null
        : Math.max(1, Number(quotaRaw));

    const plan = await appDb.plan.create({
      data: {
        name,
        description: body.description?.trim() || null,
        priceMonthly: Math.max(0, Number(body.priceMonthly) || 0),
        durationMonths: Number(body.durationMonths) === 3 ? 3 : 1, // PURCHASE_TERMS: monthly or 3 months
        toolQuota,
        sortOrder: Number(body.sortOrder) || 0,
        isActive: body.isActive === undefined ? true : Boolean(body.isActive),
        features: features ?? [],
        ttsIncluded: body.ttsIncluded === undefined ? true : Boolean(body.ttsIncluded),
        ownerTherapistId: owner ?? null,
        ...limits,
      },
    });

    await audit(req, auth, 'plan.create', { type: 'Plan', id: plan.id }, { after: plan });
    return res.json({ plan });
  } catch (error: any) {
    if (error.code === 'P2002') {
      return res.status(409).json({ error: 'A plan with that name already exists.' });
    }
    return send(res, errorResponse(error, 'Admin plans POST error'));
  }
}));

// ---- /api/admin/plans/:id ------------------------------------------------------

// PATCH /api/admin/plans/[id] — update a plan (name, pricing, quota, features,
// usage limits, active flag). A body that only flips isActive is audited as archive/unarchive.
router.patch('/admin/plans/:id', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.write');
    if (!auth.ok) return send(res, auth.response);
    const body = req.body;
    const data: any = {};

    if (body.name !== undefined) {
      data.name = String(body.name).trim();
      if (!data.name) return res.status(400).json({ error: 'Enter a name for the plan.' });
    }
    if (body.description !== undefined) data.description = body.description?.trim() || null;
    if (body.priceMonthly !== undefined) data.priceMonthly = Math.max(0, Number(body.priceMonthly) || 0);
    if (body.durationMonths !== undefined) data.durationMonths = Number(body.durationMonths) === 3 ? 3 : 1;
    if (body.sortOrder !== undefined) data.sortOrder = Number(body.sortOrder) || 0;
    if (body.isActive !== undefined) data.isActive = Boolean(body.isActive);
    if (body.ttsIncluded !== undefined) data.ttsIncluded = Boolean(body.ttsIncluded);
    const owner = await parseOwner(body);
    if (owner && typeof owner === 'object') return res.status(404).json({ error: owner.error });
    if (owner !== undefined) data.ownerTherapistId = owner;
    if (body.toolQuota !== undefined) {
      const q = body.toolQuota;
      data.toolQuota = q === null || q === '' ? null : Math.max(1, Number(q));
    }
    const features = parseFeatures(body.features);
    if (typeof features === 'string') return res.status(400).json({ error: features });
    if (features !== undefined) data.features = features;
    const limits = parsePlanLimits(body);
    if (typeof limits === 'string') return res.status(400).json({ error: limits });
    Object.assign(data, limits);

    const before = await appDb.plan.findUnique({ where: { id: req.params.id } });
    if (!before || before.deletedAt) return res.status(404).json({ error: "We couldn't find this plan. It may have been deleted." });

    const plan = await appDb.plan.update({ where: { id: req.params.id }, data });

    const keys = Object.keys(data);
    const action =
      keys.length === 1 && keys[0] === 'isActive' ? (data.isActive ? 'plan.unarchive' : 'plan.archive') : 'plan.update';
    const pick = (p: Record<string, any>) => Object.fromEntries(keys.map((k) => [k, p[k]]));
    await audit(req, auth, action, { type: 'Plan', id: plan.id }, { before: pick(before), after: pick(plan) });

    return res.json({ plan });
  } catch (error: any) {
    if (error.code === 'P2002') {
      return res.status(409).json({ error: 'A plan with that name already exists.' });
    }
    if (error.code === 'P2025') {
      return res.status(404).json({ error: "We couldn't find this plan. It may have been deleted." });
    }
    return send(res, errorResponse(error, 'Admin plan PATCH error'));
  }
}));

// DELETE /api/admin/plans/[id] — delete a plan.
// Never bought or requested: the row is removed. Otherwise it is hidden for
// good (deletedAt): it leaves every list (admin ones included) and can't be
// bought or renewed, while its subscriptions, requests and payments stay so
// billing history and reports are unchanged. Therapists on it keep access
// until their paid term ends. Its open requests (waiting for approval or for
// payment) are declined, so none of them can start the plan later.
router.delete('/admin/plans/:id', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.write');
    if (!auth.ok) return send(res, auth.response);
    const stepUp = requireRecentLogin(auth);
    if (stepUp) return send(res, stepUp);

    const plan = await appDb.plan.findUnique({ where: { id: req.params.id } });
    if (!plan || plan.deletedAt) return res.status(404).json({ error: "We couldn't find this plan. It may have been deleted." });

    const [subs, reqs] = await Promise.all([
      appDb.subscription.count({ where: { planId: req.params.id } }),
      appDb.subscriptionRequest.count({ where: { planId: req.params.id } }),
    ]);
    if (subs > 0 || reqs > 0) {
      const now = new Date();
      const [, declined] = await appDb.$transaction([
        appDb.plan.update({ where: { id: plan.id }, data: { deletedAt: now, isActive: false } }),
        appDb.subscriptionRequest.updateMany({
          where: { planId: plan.id, status: { in: ['PENDING', 'AWAITING_PAYMENT'] } },
          data: { status: 'REJECTED', reviewedAt: now },
        }),
      ]);
      await audit(req, auth, 'plan.delete', { type: 'Plan', id: plan.id }, {
        before: plan,
        after: { deletedAt: now, kept: { subscriptions: subs, requests: reqs }, requestsDeclined: declined.count },
      });
      return res.json({ success: true, kept: true, requestsDeclined: declined.count });
    }

    await appDb.plan.delete({ where: { id: req.params.id } });
    await audit(req, auth, 'plan.delete', { type: 'Plan', id: plan.id }, { before: plan });
    return res.json({ success: true });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: "We couldn't find this plan. It may have been deleted." });
    }
    if (error.code === 'P2003') {
      // Someone requested or bought it while it was being deleted.
      return res.status(409).json({ error: 'Someone just requested this plan. Try deleting it again.' });
    }
    return send(res, errorResponse(error, 'Admin plan DELETE error'));
  }
}));
