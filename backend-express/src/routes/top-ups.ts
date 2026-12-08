// Therapist side of top-ups (lib/billing/topUps.ts): see what can be bought,
// request one (approval mode) and withdraw a request. Paying goes through
// POST /api/payments/cashfree/top-up (routes/payments.ts).
import { Router } from 'express';
import { appDb } from '@/lib/core/db';
import { requireAuth } from '@/lib/http/apiAuth';
import { errorResponse } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';
import { optStr, reqStr } from '@/lib/http/validate';
import { rejectIfLimited } from '@/lib/http/rateLimit';
import { getSetting } from '@/lib/core/settings';
import { currentPlanLimits, ownLimits, planUsage } from '@/lib/billing/planLimits';
import { topUpBlockedReason, topUpExpiry, topUpLabel, TOP_UP_KINDS } from '@/lib/billing/topUps';
import { alertAdmins } from '@/lib/email/notify';
import { topUpRequestAlert } from '@/lib/email/templates';

export const router = Router();

const serializeTopUp = (t: {
  id: string; kind: string; amount: number; price: number; status: string;
  activatedAt: Date | null; expiresAt: Date | null; createdAt: Date;
}) => ({
  id: t.id,
  kind: t.kind,
  amount: t.amount,
  price: t.price,
  label: topUpLabel(t.kind as any, t.amount),
  status: t.status,
  activatedAt: t.activatedAt,
  expiresAt: t.expiresAt,
  createdAt: t.createdAt,
});

// GET /api/top-ups — for the signed-in therapist:
//   { approvalRequired, limits, usage, kinds: { SESSIONS: { available, reason, expiresAt }, … },
//     packs, active, requests }
// `limits` are the effective ones (plan + active top-ups); `kinds` says per
// kind whether a pack can be bought now and when one bought now would end.
router.get('/top-ups', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    const therapist = await appDb.profileTherapist.findUnique({ where: { userId: auth.uid }, select: { id: true } });
    if (!therapist) return res.status(403).json({ error: 'Only therapists can buy top-ups.' });

    const now = new Date();
    const [limits, usage, approvalRequired, packs, topUps] = await Promise.all([
      currentPlanLimits(therapist.id),
      planUsage(therapist.id),
      getSetting('billing.topUpApprovalBeforePayment'),
      appDb.topUpPack.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }] }),
      appDb.topUp.findMany({
        where: {
          therapistId: therapist.id,
          OR: [
            { status: 'ACTIVE', expiresAt: { gt: now } },
            { status: { in: ['PENDING', 'AWAITING_PAYMENT'] } },
          ],
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const own = limits ? ownLimits(limits) : null;
    const kinds = Object.fromEntries(
      await Promise.all(
        TOP_UP_KINDS.map(async (kind) => {
          const reason = topUpBlockedReason(own, kind);
          const expiresAt = reason ? null : await topUpExpiry(appDb, therapist.id, kind, now);
          return [kind, { available: !reason && packs.some((p) => p.kind === kind), reason, expiresAt }] as const;
        })
      )
    );

    return res.json({
      approvalRequired: Boolean(approvalRequired),
      planName: limits?.planName ?? null,
      limits: limits && {
        clients: limits.maxClients,
        sessions: limits.maxSessionsPerMonth,
        aiReports: limits.maxAiReportsPerMonth,
      },
      usage,
      kinds,
      packs: packs.map((p) => ({
        id: p.id,
        kind: p.kind,
        amount: p.amount,
        price: p.price,
        name: p.name,
        label: topUpLabel(p.kind, p.amount),
      })),
      active: topUps.filter((t) => t.status === 'ACTIVE').map(serializeTopUp),
      requests: topUps.filter((t) => t.status !== 'ACTIVE').map(serializeTopUp),
    });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Top-ups GET error'));
  }
}));

// POST /api/top-ups — request a pack while 'billing.topUpApprovalBeforePayment'
// is on. Body: { packId, note? }. One open request per kind at a time.
router.post('/top-ups', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'topup-request', limit: 10, windowMs: 60 * 60 * 1000 }, auth.uid,
      'Too many top-up requests. Wait a while and try again, or contact support.')) return;
    const packId = reqStr(req.body.packId, 'The top-up', 100);
    const note = optStr(req.body.note, 'The note', 500);

    const therapist = await appDb.profileTherapist.findUnique({ where: { userId: auth.uid }, select: { id: true, firstName: true, lastName: true } });
    if (!therapist) return res.status(403).json({ error: 'Only therapists can buy top-ups.' });
    if (!(await getSetting('billing.topUpApprovalBeforePayment'))) {
      return res.status(409).json({ error: "Top-ups don't need approval right now: you can buy one straight away. Refresh the page." });
    }

    const pack = await appDb.topUpPack.findUnique({ where: { id: packId } });
    if (!pack || !pack.isActive) return res.status(404).json({ error: 'That top-up is no longer available. Refresh the page to see the current ones.' });
    const limits = await currentPlanLimits(therapist.id);
    const blocked = topUpBlockedReason(limits && ownLimits(limits), pack.kind);
    if (blocked) return res.status(400).json({ error: blocked });

    const open = await appDb.topUp.findFirst({
      where: { therapistId: therapist.id, kind: pack.kind, status: { in: ['PENDING', 'AWAITING_PAYMENT'] } },
      select: { status: true },
    });
    if (open) {
      return res.status(409).json({
        error: open.status === 'PENDING'
          ? 'You already have a top-up request of this kind waiting for approval.'
          : 'You already have an approved top-up of this kind waiting for payment. Pay for it, or withdraw it first.',
      });
    }

    const topUp = await appDb.topUp.create({
      data: { therapistId: therapist.id, packId: pack.id, kind: pack.kind, amount: pack.amount, price: pack.price, status: 'PENDING', note: note || null },
    });
    await alertAdmins('billing', topUpRequestAlert({
      therapistName: `${therapist.firstName} ${therapist.lastName}`.trim() || 'A therapist',
      label: topUpLabel(topUp.kind, topUp.amount),
      price: topUp.price,
    })).catch(() => {});
    return res.json({ topUp: serializeTopUp(topUp) });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Top-up request error'));
  }
}));

// DELETE /api/top-ups/:id — withdraw a request that hasn't been paid.
router.delete('/top-ups/:id', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    const id = reqStr(req.params.id, 'The top-up', 100);
    const therapist = await appDb.profileTherapist.findUnique({ where: { userId: auth.uid }, select: { id: true } });
    const { count } = therapist
      ? await appDb.topUp.updateMany({
          where: { id, therapistId: therapist.id, status: { in: ['PENDING', 'AWAITING_PAYMENT'] } },
          data: { status: 'CANCELLED', reviewedAt: new Date() },
        })
      : { count: 0 };
    if (!count) return res.status(409).json({ error: 'This top-up request has already been paid, rejected or withdrawn. Refresh the page.' });
    return res.json({ success: true });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Top-up withdraw error'));
  }
}));
