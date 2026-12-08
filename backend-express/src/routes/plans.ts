import { Router } from 'express';
import { appDb } from '@/lib/core/db';
import { errorResponse } from '@/lib/http/apiError';
import { handle, queryParams, send } from '@/lib/http/reply';
import { requireAdmin, requireAuth } from '@/lib/http/apiAuth';
import { rejectIfLimited } from '@/lib/http/rateLimit';
import { liveOffers, offerView, planOfferPrices } from '@/lib/billing/offers';
import { PURCHASE_TERMS } from '@/lib/billing/purchase';
import { CUSTOM_PLAN_MAX, customPlanConfig, getOrCreateCustomPlan, parseCustomChoice, priceCustomPlan } from '@/lib/billing/customPlan';

export const router = Router();

// ---- /api/plans ----------------------------------------------------------------

// GET /api/plans — list active subscription plans (therapist + admin facing),
// full rows including `features` (the admin-written card bullets).
// Pass ?all=1 to include inactive plans (admin catalog management; admins only).
// Without it each plan carries `offer`: the running sale price per term
// ({ [months]: { name, endsAt, discount, total } }) or null.

router.get('/plans', handle(async (req, res) => {
  try {
    const searchParams = queryParams(req);
    const includeInactive = searchParams.get('all') === '1';
    if (includeInactive) {
      const admin = await requireAdmin(req, 'billing.read');
      if (!admin.ok) return send(res, admin.response);
    }

    // Therapist-built custom plans are private: never listed here.
    const plans = await appDb.plan.findMany({
      where: includeInactive ? { ownerTherapistId: null } : { isActive: true, ownerTherapistId: null },
      orderBy: [{ sortOrder: 'asc' }, { priceMonthly: 'asc' }],
    });
    if (includeInactive) return res.json({ plans });

    const offers = await liveOffers();
    return res.json({ plans: plans.map((p) => ({ ...p, offer: planOfferPrices(offers, p, PURCHASE_TERMS) })) });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Plans GET error'));
  }
}));

// ---- /api/plans/custom ---------------------------------------------------------

// GET /api/plans/custom — whether therapists may build their own plan, the
// per-unit monthly rates (INR) and the most of each they may pick.
router.get('/plans/custom', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    const [{ enabled, rates }, offers] = await Promise.all([customPlanConfig(), liveOffers()]);
    return res.json({
      enabled,
      rates: enabled ? rates : null,
      max: CUSTOM_PLAN_MAX,
      // Running sale offers on custom plans; the biggest discount applies.
      offers: enabled ? offers.filter((o) => o.appliesToCustomPlans).map(offerView) : [],
    });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Custom plan config error'));
  }
}));

// POST /api/plans/custom — body { sessions, clients, aiReports, sttMinutes, tts }.
// Prices the choice from the admin's rates and returns the therapist's own
// plan for it ({ plan }), created or reused. Buy it like any other plan.
router.post('/plans/custom', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'custom-plan', limit: 30, windowMs: 60 * 60 * 1000 }, auth.uid,
      "You've built a lot of plans in the last hour. Wait a while and try again.")) return;
    const therapist = await appDb.profileTherapist.findUnique({ where: { userId: auth.uid }, select: { id: true } });
    if (!therapist) return res.status(403).json({ error: 'Only therapists can build a plan.' });

    const { enabled, rates } = await customPlanConfig();
    if (!enabled) return res.status(409).json({ error: "Custom plans aren't available right now. Choose one of the plans above." });
    const choice = parseCustomChoice(req.body ?? {});
    if (typeof choice === 'string') return res.status(400).json({ error: choice });
    const price = priceCustomPlan(rates, choice);
    if (price < 1) return res.status(400).json({ error: "This plan has no price yet, so it can't be bought. Contact support." });

    const plan = await getOrCreateCustomPlan(therapist.id, choice, price);
    return res.json({ plan: { ...plan, offer: planOfferPrices(await liveOffers(), plan, PURCHASE_TERMS) } });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Custom plan build error'));
  }
}));
