import { Router } from 'express';
import { appDb } from '@/lib/core/db';
import { errorResponse } from '@/lib/http/apiError';
import { handle, queryParams, send } from '@/lib/http/reply';
import { requireAdmin, requireAuth } from '@/lib/http/apiAuth';
import { liveOffers, planOfferPrices } from '@/lib/billing/offers';
import { PURCHASE_TERMS } from '@/lib/billing/purchase';

export const router = Router();

// ---- /api/plans ----------------------------------------------------------------

// GET /api/plans — list active subscription plans (therapist + admin facing),
// full rows including `features` (the admin-written card bullets).
// Pass ?all=1 to include inactive plans (admin catalog management; admins only).
// Without it, a signed-in therapist also gets the plans an admin made just
// for them (ownerTherapistId), and each plan carries `offer`: the running sale price per term
// ({ [months]: { name, endsAt, discount, total } }) or null.

router.get('/plans', handle(async (req, res) => {
  try {
    const searchParams = queryParams(req);
    const includeInactive = searchParams.get('all') === '1';
    if (includeInactive) {
      const admin = await requireAdmin(req, 'billing.read');
      if (!admin.ok) return send(res, admin.response);
    }

    if (includeInactive) {
      const plans = await appDb.plan.findMany({ where: { ownerTherapistId: null, deletedAt: null }, orderBy: [{ sortOrder: 'asc' }, { priceMonthly: 'asc' }] });
      return res.json({ plans });
    }

    // Therapist-specific plans: only the professional each one is for sees it.
    // Signing in is optional here, so a bad token just means "catalog only".
    let therapistId: string | null = null;
    if (req.headers.authorization) {
      const auth = await requireAuth(req);
      if (auth.ok) {
        const t = await appDb.profileTherapist.findUnique({ where: { userId: auth.uid }, select: { id: true } });
        therapistId = t?.id ?? null;
      }
    }
    const plans = await appDb.plan.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        OR: therapistId ? [{ ownerTherapistId: null }, { ownerTherapistId: therapistId }] : [{ ownerTherapistId: null }],
      },
      orderBy: [{ sortOrder: 'asc' }, { priceMonthly: 'asc' }],
    });

    const offers = await liveOffers();
    return res.json({ plans: plans.map((p) => ({ ...p, offer: planOfferPrices(offers, p, PURCHASE_TERMS) })) });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Plans GET error'));
  }
}));
