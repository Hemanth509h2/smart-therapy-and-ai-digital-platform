import { Router, type Request } from 'express';
import { appDb } from '@/lib/core/db';
import { requireAuth } from '@/lib/http/apiAuth';
import { resolveCurrent, serializeSubscription } from '@/lib/billing/subscriptions';
import { errorResponse, logError, notYourProfile } from '@/lib/http/apiError';
import { getSetting } from '@/lib/core/settings';
import { ALL_MODULE_IDS } from '@/lib/modules/modules';
import { pricePurchase, purchaseTerm, TERM_ERROR } from '@/lib/billing/purchase';
import { handle, queryParams, send } from '@/lib/http/reply';
import { optNumber, optStr, reqStr, strList } from '@/lib/http/validate';
import { adminOverride } from '@/lib/http/adminAccess';
import { verifiedEmailOf } from '@/lib/billing/coupons';
import { alertAdmins, deliver, notify } from '@/lib/email/notify';
import { planCancelledEmail, planRequestReceivedEmail } from '@/lib/email/templates';
import { planCancelledAlert, planRequestAlert } from '@/lib/email/templates';
import { rejectIfLimited } from '@/lib/http/rateLimit';
import { planOwnerProblem } from '@/lib/billing/planOwner';
import { startTrial, trialBlocker, trialConfig, trialOfferFor } from '@/lib/billing/trial';
import { audit } from '@/lib/admin/audit';

export const router = Router();

// ---- /api/subscriptions --------------------------------------------------------

// The caller must own the therapist profile. Otherwise an admin may view the
// plan with billing.read, or request one on the professional's behalf with
// billing.write; either is recorded in the admin audit log.
async function mayAccessTherapist(
  req: Request,
  auth: { uid: string; email: string | null },
  therapistId: string,
  mode: 'read' | 'write'
) {
  const therapist = await appDb.profileTherapist.findUnique({ where: { id: therapistId }, select: { userId: true } });
  if (therapist?.userId === auth.uid) return true;
  const target = { type: 'ProfileTherapist', id: therapistId };
  return mode === 'read'
    ? adminOverride(req, auth, 'billing.read', 'subscription.view', target)
    : adminOverride(req, auth, 'billing.write', 'subscription_request.create_for_therapist', target);
}

// GET /api/subscriptions?therapistId= — a therapist's current plan (or null for
// free tier), any open request (waiting for an admin, or approved and waiting
// for payment, with its price), whether plans need approval before payment,
// and their term history.

router.get('/subscriptions', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);

    const searchParams = queryParams(req);
    const therapistId = searchParams.get('therapistId');
    if (!therapistId || therapistId.length > 100) {
      return res.status(400).json({ error: "Your therapist profile hasn't loaded yet. Refresh the page and try again." });
    }
    if (!(await mayAccessTherapist(req, auth, therapistId, 'read'))) {
      return send(res, notYourProfile("this therapist's plan"));
    }

    const [subs, pending, approvalRequired, trialOffer] = await Promise.all([
      appDb.subscription.findMany({
        where: { therapistId },
        include: { plan: true },
        orderBy: { startedAt: 'desc' },
      }),
      appDb.subscriptionRequest.findFirst({
        where: { therapistId, status: { in: ['PENDING', 'AWAITING_PAYMENT'] } },
        include: { plan: true },
        orderBy: { createdAt: 'desc' },
      }),
      getSetting('billing.approvalBeforePayment'),
      trialOfferFor(therapistId),
    ]);

    const current = resolveCurrent(subs);

    return res.json({
      current: serializeSubscription(current),
      pendingRequest: pending
        ? {
            id: pending.id,
            planId: pending.planId,
            planName: pending.plan.name,
            months: pending.months,
            modules: pending.modules,
            status: pending.status,
            couponCode: pending.couponCode,
            offerName: pending.offerName,
            subtotal: pending.subtotal ?? pending.plan.priceMonthly * pending.months,
            discount: pending.discount ?? 0,
            total: pending.total ?? pending.plan.priceMonthly * pending.months,
            createdAt: pending.createdAt,
            reviewedAt: pending.reviewedAt,
          }
        : null,
      approvalRequired,
      // Shown on Plans only when available: trials on, none used, no active plan.
      trialOffer: trialOffer.available ? trialOffer : null,
      history: subs.map((s) => serializeSubscription({ ...s })),
    });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Subscriptions GET error'));
  }
}));

// ---- /api/subscriptions/trial --------------------------------------------------

// POST /api/subscriptions/trial — the signed-in therapist starts their free
// trial (lib/billing/trial.ts). Only while an admin has trials switched on,
// once per therapist, and not over an active plan.
router.post('/subscriptions/trial', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'subscription-trial', limit: 5, windowMs: 60 * 60 * 1000 }, auth.uid)) return;

    const therapist = await appDb.profileTherapist.findUnique({ where: { userId: auth.uid }, select: { id: true } });
    if (!therapist) return res.status(403).json({ error: 'Only therapists have plans.' });

    const cfg = await trialConfig();
    if (!cfg.ok) return res.status(400).json({ error: 'A free trial is not available right now.' });
    const blocked = await trialBlocker(therapist.id);
    if (blocked) return res.status(409).json({ error: blocked === 'There is already an active plan.' ? 'You already have an active plan.' : "You've already used your free trial." });

    const subscription = await startTrial(therapist.id, cfg.plan, cfg.days);
    await audit(req, auth, 'subscription.trial', { type: 'ProfileTherapist', id: therapist.id }, {
      after: { subscriptionId: subscription.id, planId: cfg.plan.id, planName: cfg.plan.name, days: cfg.days, by: 'therapist' },
    });
    return res.json({ success: true, planName: cfg.plan.name, days: cfg.days, endsAt: subscription.currentPeriodEnd });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Start trial error', "We couldn't start your free trial. Please try again."));
  }
}));

// ---- /api/subscriptions/cancel -------------------------------------------------

// POST /api/subscriptions/cancel — the signed-in therapist cancels (or undoes
// cancelling) their current plan. Body: { undo?: boolean }
//
// Cancelling does not end access: the term was paid for, so it stays ACTIVE
// until currentPeriodEnd and simply isn't renewed. No refund is issued.
// (An admin "cancel" in /api/admin/subscriptions/[id] still ends it at once.)
router.post('/subscriptions/cancel', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'subscription-cancel', limit: 10, windowMs: 60 * 60 * 1000 }, auth.uid)) return;

    const { undo } = req.body;
    if (undo !== undefined && undo !== null && typeof undo !== 'boolean') {
      return res.status(400).json({ error: 'undo must be true or false.' });
    }

    const therapist = await appDb.profileTherapist.findUnique({ where: { userId: auth.uid } });
    if (!therapist) {
      return res.status(403).json({ error: 'Only therapists have plans.' });
    }

    const subs = await appDb.subscription.findMany({
      where: { therapistId: therapist.id },
      include: { plan: true },
    });
    const current = resolveCurrent(subs);
    if (!current) {
      return res.status(404).json({ error: 'You have no active plan to cancel.' });
    }

    const updated = await appDb.subscription.update({
      where: { id: current.id },
      data: { cancelledAt: undo ? null : current.cancelledAt ?? new Date() },
      include: { plan: true },
    });

    // Email only on a real change (cancelling twice, or undoing nothing, is silent).
    const changed = undo ? current.cancelledAt != null : current.cancelledAt == null;
    if (changed) {
      const undone = Boolean(undo);
      const name = `${therapist.firstName} ${therapist.lastName}`.trim();
      await deliver([
        notify('billing', auth.email, planCancelledEmail({ firstName: therapist.firstName, planName: updated.plan.name, endsAt: updated.currentPeriodEnd, undone })),
        alertAdmins('billing', planCancelledAlert({ therapistName: name, planName: updated.plan.name, endsAt: updated.currentPeriodEnd, undone })),
      ]);
    }

    return res.json({ current: serializeSubscription(updated) });
  } catch (error: any) {
    logError('Subscription cancel error', error);
    return res.status(500).json({ error: "We couldn't update your plan cancellation. Please try again." });
  }
}));

// ---- /api/subscriptions/request ------------------------------------------------

// POST /api/subscriptions/request — a therapist requests a plan (pending admin
// approval). Body: { therapistId, planId, months?, modules?, note?, couponCode? }
// `modules` are the specific tools the therapist wants; capped by the plan's
// toolQuota (ignored for unlimited plans). The price (with any coupon) is
// stored for the admin to see; approval re-prices it and fixes what is paid.
router.post('/subscriptions/request', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'subscription-request', limit: 10, windowMs: 60 * 60 * 1000 }, auth.uid, 'Too many plan requests. Wait a while and try again, or contact support.')) return;

    const { therapistId, planId, months, modules, note, couponCode } = req.body;
    optStr(note, 'The note', 1_000);
    optStr(couponCode, 'The coupon code', 40);
    strList(modules, 'Modules', 100, 100);
    optStr(therapistId, 'The therapist profile', 100);
    optStr(planId, 'The plan', 100);
    optNumber(months, 'The number of months', 1, 36);

    if (!therapistId || !planId) {
      return res.status(400).json({
          error: !planId
            ? 'Choose a plan first.'
            : "Your therapist profile hasn't loaded yet. Refresh the page and try again.",
        });
    }
    if (!(await mayAccessTherapist(req, auth, therapistId, 'write'))) {
      return send(res, notYourProfile('this therapist profile'));
    }

    const [therapist, plan, existingPending] = await Promise.all([
      appDb.profileTherapist.findUnique({ where: { id: therapistId } }),
      appDb.plan.findUnique({ where: { id: planId } }),
      appDb.subscriptionRequest.findFirst({ where: { therapistId, status: { in: ['PENDING', 'AWAITING_PAYMENT'] } } }),
    ]);

    if (!therapist) return res.status(404).json({ error: "We couldn't find your therapist profile. Refresh the page or sign in again." });
    if (!plan || !plan.isActive) {
      return res.status(404).json({ error: 'That plan is no longer available. Choose another plan on the Plans page.' });
    }
    const custom = planOwnerProblem(plan, therapistId);
    if (custom) return res.status(custom.status).json({ error: custom.error });
    if (existingPending) {
      return res.status(409).json({
          error:
            existingPending.status === 'AWAITING_PAYMENT'
              ? 'You have an approved plan waiting for payment. Pay for it or withdraw it first.'
              : 'You already have a pending request awaiting admin approval.',
        });
    }

    // Keep only known module ids.
    const cleaned = Array.isArray(modules)
      ? Array.from(new Set(modules.filter((m: string) => ALL_MODULE_IDS.includes(m))))
      : [];

    // Enforce the plan's tool quota (null = unlimited, tool selection ignored).
    if (plan.toolQuota != null) {
      if (cleaned.length === 0) {
        return res.status(400).json({ error: 'Select at least one tool for this plan.' });
      }
      if (cleaned.length > plan.toolQuota) {
        return res.status(400).json({ error: `This plan includes up to ${plan.toolQuota} tools. Remove some tools or choose a bigger plan.` });
      }
    }

    const months_ = purchaseTerm(months, plan);
    if (months_ == null) return res.status(400).json({ error: TERM_ERROR });

    // The coupon's email binding is checked against the caller's verified
    // token email (an admin requesting for someone has no such token for them;
    // the coupon lib then asks Firebase whether the therapist's email is verified).
    const ownRequest = therapist.userId === auth.uid;
    const price = await pricePurchase({
      plan, months: months_, therapistId, couponCode,
      verifiedEmail: ownRequest ? verifiedEmailOf(auth) : undefined,
    });
    if (!price.ok) return res.status(400).json({ error: price.error });
    const { priced } = price;

    const created = await appDb.subscriptionRequest.create({
      data: {
        therapistId,
        planId,
        months: months_,
        modules: plan.toolQuota == null ? [] : cleaned,
        note: note?.trim() || null,
        couponId: priced.coupon?.couponId ?? null,
        couponCode: priced.coupon?.couponCode ?? null,
        offerId: priced.offer?.offerId ?? null,
        offerName: priced.offer?.offerName ?? null,
        subtotal: priced.subtotal,
        discount: priced.discount,
        total: priced.total,
      },
    });

    const needsApproval = Boolean(await getSetting('billing.approvalBeforePayment').catch(() => true));
    const total = Number(priced.total);
    await deliver([
      notify('billing', auth.email, planRequestReceivedEmail({ firstName: therapist.firstName, planName: plan.name, months: months_, total, needsApproval })),
      alertAdmins('billing', planRequestAlert({
        therapistName: `${therapist.firstName} ${therapist.lastName}`.trim(),
        planName: plan.name, months: months_, total, needsApproval,
      })),
    ]);

    return res.json({ success: true, req: created });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Subscription req POST error'));
  }
}));

// ---- /api/subscriptions/request/:id --------------------------------------------

// DELETE /api/subscriptions/request/:id — the therapist withdraws their own
// request, while it waits for an admin or for payment. A Cashfree order
// already started for it still activates the plan if it gets paid.
router.delete('/subscriptions/request/:id', handle(async (request, res) => {
  try {
    const auth = await requireAuth(request);
    if (!auth.ok) return send(res, auth.response);
    reqStr(request.params.id, 'The plan request', 100);

    const therapist = await appDb.profileTherapist.findUnique({ where: { userId: auth.uid }, select: { id: true } });
    const req = await appDb.subscriptionRequest.findUnique({ where: { id: request.params.id }, select: { therapistId: true } });
    if (!therapist || !req || req.therapistId !== therapist.id) {
      return res.status(404).json({ error: "We couldn't find that plan request. It may already have been withdrawn." });
    }

    const { count } = await appDb.subscriptionRequest.updateMany({
      where: { id: request.params.id, status: { in: ['PENDING', 'AWAITING_PAYMENT'] } },
      data: { status: 'CANCELLED', reviewedAt: new Date() },
    });
    if (!count) return res.status(409).json({ error: 'This plan request has already been approved, rejected or withdrawn.' });
    return res.json({ success: true });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Subscription request withdraw error'));
  }
}));
