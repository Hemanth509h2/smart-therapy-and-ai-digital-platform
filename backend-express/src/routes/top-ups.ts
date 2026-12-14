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
import { CUSTOM_TOP_UP_MAX, customTopUpRates, resolveTopUpChoice, topUpBlockedReason, topUpExpiry, topUpLabel, TOP_UP_KINDS } from '@/lib/billing/topUps';
import { alertAdmins } from '@/lib/email/notify';
import { liveOffers, offerView, priceTopUpWithOffers } from '@/lib/billing/offers';
import { topUpRequestAlert } from '@/lib/email/templates';

export const router = Router();

const serializeTopUp = (t: {
  id: string; kind: string; amount: number; price: number; listPrice: number | null; offerName: string | null;
  status: string; activatedAt: Date | null; expiresAt: Date | null; createdAt: Date;
}) => ({
  id: t.id,
  kind: t.kind,
  amount: t.amount,
  price: t.price,
  listPrice: t.listPrice,
  offerName: t.offerName,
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
    const [limits, usage, approvalRequired, packs, topUps, customRates, offers] = await Promise.all([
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
      customTopUpRates(),
      liveOffers(),
    ]);
    const topUpOffers = offers.filter((o) => o.topUpKinds.length > 0);

    const own = limits ? ownLimits(limits) : null;
    const kinds = Object.fromEntries(
      await Promise.all(
        TOP_UP_KINDS.map(async (kind) => {
          const reason = topUpBlockedReason(own, kind);
          const expiresAt = reason ? null : await topUpExpiry(appDb, therapist.id, kind, now);
          // Buyable as a pack or, when the admin set a rate, as a custom amount.
          const custom = !reason && customRates[kind] > 0;
          return [kind, { available: !reason && (custom || packs.some((p) => p.kind === kind)), custom, reason, expiresAt }] as const;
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
        sttMinutes: limits.maxSttMinutesPerMonth,
      },
      ttsIncluded: limits?.ttsIncluded ?? true,
      // INR per unit for a custom amount (0 = not offered) and the most allowed.
      customRates,
      customMax: CUSTOM_TOP_UP_MAX,
      usage,
      kinds,
      // Running sale offers on top-ups (for custom amounts; packs come priced).
      offers: topUpOffers.map(offerView),
      packs: packs.map((p) => {
        const sale = priceTopUpWithOffers(topUpOffers, p.kind, p.price);
        return {
          id: p.id,
          kind: p.kind,
          amount: p.amount,
          price: sale.price,
          listPrice: p.price,
          offerName: sale.offer?.name ?? null,
          offerEndsAt: sale.offer?.endsAt ?? null,
          name: p.name,
          label: topUpLabel(p.kind, p.amount),
        };
      }),
      active: topUps.filter((t) => t.status === 'ACTIVE').map(serializeTopUp),
      requests: topUps.filter((t) => t.status !== 'ACTIVE').map(serializeTopUp),
    });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Top-ups GET error'));
  }
}));

// POST /api/top-ups — request a top-up while 'billing.topUpApprovalBeforePayment'
// is on. Body: { packId, note? } or { kind, amount, note? } for a custom
// amount. One open request per kind at a time.
router.post('/top-ups', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'topup-request', limit: 10, windowMs: 60 * 60 * 1000 }, auth.uid,
      'Too many top-up requests. Wait a while and try again, or contact support.')) return;
    optStr(req.body.packId, 'The top-up', 100);
    const note = optStr(req.body.note, 'The note', 500);

    const therapist = await appDb.profileTherapist.findUnique({ where: { userId: auth.uid }, select: { id: true, firstName: true, lastName: true } });
    if (!therapist) return res.status(403).json({ error: 'Only therapists can buy top-ups.' });
    if (!(await getSetting('billing.topUpApprovalBeforePayment'))) {
      return res.status(409).json({ error: "Top-ups don't need approval right now: you can buy one straight away. Refresh the page." });
    }

    const pack = await resolveTopUpChoice(req.body);
    if (!pack.ok) return res.status(pack.status).json({ error: pack.error });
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
      data: {
        therapistId: therapist.id, packId: pack.packId, kind: pack.kind, amount: pack.amount, price: pack.price,
        // The offer price is kept for this request through approval and payment.
        listPrice: pack.offer ? pack.listPrice : null,
        offerId: pack.offer?.offerId ?? null,
        offerName: pack.offer?.offerName ?? null,
        status: 'PENDING', note: note || null,
      },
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
