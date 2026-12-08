import { Router } from 'express';
import { appDb } from '@/lib/core/db';
import { requireAdmin } from '@/lib/http/apiAuth';
import { audit } from '@/lib/admin/audit';
import { checkOffer, parseOfferBody } from '@/lib/billing/offers';
import { errorResponse } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';

export const router = Router();

// Sale offers (lib/billing/offers.ts): automatic discounts on plans, custom
// plans and top-ups for a while, no code needed.

const NOT_FOUND = "We couldn't find this offer. It may have been deleted.";

// ---- /api/admin/offers ---------------------------------------------------------

// GET /api/admin/offers — every offer, newest first, with useCount (PAID
// orders priced with it) and discountTotal (₹ given away through it).
router.get('/admin/offers', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.read');
    if (!auth.ok) return send(res, auth.response);
    const [offers, used] = await Promise.all([
      appDb.offer.findMany({ orderBy: { createdAt: 'desc' } }),
      appDb.payment.groupBy({
        by: ['offerId'],
        where: { offerId: { not: null }, orderStatus: 'PAID' },
        _count: { _all: true },
        _sum: { discount: true },
      }),
    ]);
    return res.json({
      offers: offers.map((o) => {
        const u = used.find((r) => r.offerId === o.id);
        return { ...o, useCount: u?._count._all ?? 0, discountTotal: Number(u?._sum.discount ?? 0) };
      }),
    });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin offers GET error'));
  }
}));

// POST /api/admin/offers — create an offer.
// Body: { name, type: PERCENT|FLAT, discountValue, description?, appliesToPlans?, planIds?,
//         appliesToCustomPlans?, topUpKinds?, startsAt?, endsAt?, isActive? }
router.post('/admin/offers', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.write');
    if (!auth.ok) return send(res, auth.response);
    const data = parseOfferBody(req.body);
    if (typeof data === 'string') return res.status(400).json({ error: data });
    const invalid = checkOffer({
      startsAt: null, endsAt: null, appliesToPlans: true, appliesToCustomPlans: false, topUpKinds: [], ...data,
    } as any);
    if (invalid) return res.status(400).json({ error: invalid });

    const offer = await appDb.offer.create({ data: { ...(data as any), createdBy: auth.uid } });
    await audit(req, auth, 'offer.create', { type: 'Offer', id: offer.id }, { after: offer });
    return res.json({ offer });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin offers POST error'));
  }
}));

// ---- /api/admin/offers/:id -----------------------------------------------------

// PATCH /api/admin/offers/:id — edit any field. A body that only flips
// isActive is audited as enable/disable. Requests already priced with the
// offer keep their price.
router.patch('/admin/offers/:id', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.write');
    if (!auth.ok) return send(res, auth.response);
    const data = parseOfferBody(req.body, true);
    if (typeof data === 'string') return res.status(400).json({ error: data });

    const before = await appDb.offer.findUnique({ where: { id: req.params.id } });
    if (!before) return res.status(404).json({ error: NOT_FOUND });
    const invalid = checkOffer({ ...before, ...data } as any);
    if (invalid) return res.status(400).json({ error: invalid });

    const offer = await appDb.offer.update({ where: { id: req.params.id }, data });
    const keys = Object.keys(data);
    const action =
      keys.length === 1 && keys[0] === 'isActive' ? (data.isActive ? 'offer.enable' : 'offer.disable') : 'offer.update';
    const pick = (o: Record<string, any>) => Object.fromEntries(keys.map((k) => [k, o[k]]));
    await audit(req, auth, action, { type: 'Offer', id: offer.id }, { before: pick(before), after: pick(offer) });
    return res.json({ offer });
  } catch (error: any) {
    if (error.code === 'P2025') return res.status(404).json({ error: NOT_FOUND });
    return send(res, errorResponse(error, 'Admin offer PATCH error'));
  }
}));

// DELETE /api/admin/offers/:id — remove an offer nothing was priced with.
// One on any order, plan request or top-up is refused (409): end or disable
// it instead, so billing history keeps its link.
router.delete('/admin/offers/:id', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.write');
    if (!auth.ok) return send(res, auth.response);

    const offer = await appDb.offer.findUnique({ where: { id: req.params.id } });
    if (!offer) return res.status(404).json({ error: NOT_FOUND });

    const where = { offerId: req.params.id };
    const [payments, requests, topUps] = await Promise.all([
      appDb.payment.count({ where }),
      appDb.subscriptionRequest.count({ where }),
      appDb.topUp.count({ where }),
    ]);
    if (payments + requests + topUps > 0) {
      return res.status(409).json({
        error: `${offer.name} has already been used for a purchase, so it can't be deleted. Disable it instead.`,
        code: 'OFFER_IN_USE',
      });
    }

    await appDb.offer.delete({ where: { id: req.params.id } });
    await audit(req, auth, 'offer.delete', { type: 'Offer', id: offer.id }, { before: offer });
    return res.json({ success: true });
  } catch (error: any) {
    if (error.code === 'P2025') return res.status(404).json({ error: NOT_FOUND });
    return send(res, errorResponse(error, 'Admin offer DELETE error'));
  }
}));
