// Pricing and ₹0 activation for plan purchases, shared by the therapist
// request, admin approval and checkout routes.
//
// Flow while the 'billing.approvalBeforePayment' setting is on: the therapist
// requests a plan (with any coupon) → an admin approves it → if the total is
// ₹0 the plan starts at once, otherwise the request waits for payment and
// starts when Cashfree reports the order PAID (lib/billing/cashfree.ts).
import { randomUUID } from 'crypto';
import type { Plan, Prisma } from '.prisma/app-client';
import { applyCoupon, lockAndRecheckCoupon } from '@/lib/billing/coupons';
import { bestPlanOffer, liveOffers } from '@/lib/billing/offers';
import { activatePlan } from '@/lib/billing/subscriptions';
import { PublicError } from '@/lib/http/apiError';

/**
 * Terms a therapist can buy a plan for: monthly or 3 months (6- and 12-month
 * terms were removed 2026-12-07). Admins can still grant other lengths from
 * the admin pages, and requests made before the change can still be paid.
 */
export const PURCHASE_TERMS: readonly number[] = [1, 3];

/**
 * The term for a purchase: `months` when it is one of PURCHASE_TERMS, the
 * plan's default term when none was given (or 1 when that default isn't
 * offered), or null for any other number.
 */
export function purchaseTerm(months: unknown, plan: { durationMonths: number }): number | null {
  if (months == null || months === '') {
    return PURCHASE_TERMS.includes(plan.durationMonths) ? plan.durationMonths : 1;
  }
  const m = Number(months);
  return PURCHASE_TERMS.includes(m) ? m : null;
}

export const TERM_ERROR = 'Choose a monthly or 3-month term.';

export interface Priced {
  subtotal: number;
  /** The coupon's or the offer's amount: never both (they don't stack). */
  discount: number;
  total: number;
  coupon: { couponId: string; couponCode: string } | null;
  offer: { offerId: string; offerName: string } | null;
  /** A valid coupon was entered but the offer took at least as much off, so it wasn't used. */
  couponSkipped?: boolean;
}

/**
 * Prices `months` of `plan`: the best running sale offer, or the coupon if
 * one is given and it takes more off (the offer wins a tie, so no coupon use
 * is spent). `keepOfferId`: the offer a request was priced with, honoured at
 * approval even if it has ended since.
 */
export async function pricePurchase(opts: {
  plan: Plan;
  months: number;
  therapistId: string;
  couponCode?: unknown;
  excludeRequestId?: string;
  /** verifiedEmailOf(auth) when the therapist is the caller (email-bound coupons). */
  verifiedEmail?: string | null;
  keepOfferId?: string | null;
}): Promise<{ ok: true; priced: Priced } | { ok: false; error: string }> {
  const subtotal = opts.plan.priceMonthly * opts.months;
  const best = subtotal > 0 ? bestPlanOffer(await liveOffers(opts.keepOfferId), opts.plan, subtotal) : null;
  const withOffer = (extra?: Partial<Priced>): Priced => ({
    subtotal,
    discount: best?.discount ?? 0,
    total: subtotal - (best?.discount ?? 0),
    coupon: null,
    offer: best ? { offerId: best.offer.id, offerName: best.offer.name } : null,
    ...extra,
  });
  if (!opts.couponCode || !String(opts.couponCode).trim()) return { ok: true, priced: withOffer() };
  if (subtotal <= 0) return { ok: false, error: 'Coupons only apply to paid plans.' };
  const r = await applyCoupon(opts.couponCode, opts);
  if (!r.ok) return r;
  if (best && best.discount >= r.discount) return { ok: true, priced: withOffer({ couponSkipped: true }) };
  return {
    ok: true,
    priced: {
      subtotal: r.subtotal, discount: r.discount, total: r.total,
      coupon: { couponId: r.coupon.id, couponCode: r.coupon.code }, offer: null,
    },
  };
}

/**
 * Marks the therapist's other open requests REJECTED, so approving one later
 * can't replace the plan that just started.
 */
export async function closeOpenRequests(tx: Prisma.TransactionClient, therapistId: string, exceptRequestId?: string | null) {
  await tx.subscriptionRequest.updateMany({
    where: {
      therapistId,
      status: { in: ['PENDING', 'AWAITING_PAYMENT'] },
      ...(exceptRequestId ? { id: { not: exceptRequestId } } : {}),
    },
    data: { status: 'REJECTED', reviewedAt: new Date() },
  });
}

/**
 * Starts a plan that costs nothing (a free plan, or a coupon covering the
 * whole order) without Cashfree. A coupon use is recorded as a PAID ₹0
 * Payment so it counts toward the coupon's limits. Run inside a transaction:
 * the coupon's limits are re-checked there under a row lock, so parallel ₹0
 * checkouts can't both take its last use (throws a 409 PublicError instead).
 */
export async function activateFreePurchase(
  tx: Prisma.TransactionClient,
  opts: {
    therapistId: string;
    userId: string;
    plan: Plan;
    months: number;
    modules: string[];
    priced: Priced;
    requestId?: string;
  }
) {
  // Claim the request first: the conditional update locks its row, so when two
  // ₹0 submits for one approved request run at once, the second waits, finds
  // it APPROVED and fails here instead of starting a second subscription.
  if (opts.requestId) {
    const { count } = await tx.subscriptionRequest.updateMany({
      where: { id: opts.requestId, status: { in: ['PENDING', 'AWAITING_PAYMENT'] } },
      data: { status: 'APPROVED', reviewedAt: new Date() },
    });
    if (!count) throw new PublicError('This plan request has already been processed. Refresh the page to see your plan.', 409);
  }

  // Pricing checked the coupon's uses outside this transaction; check again
  // under the lock before recording this use.
  if (opts.priced.coupon) {
    await lockAndRecheckCoupon(tx, opts.priced.coupon.couponId, opts.therapistId, opts.requestId);
  }

  const subscriptionId = randomUUID();
  const { subscription, grantedModules } = await activatePlan(tx, {
    therapistId: opts.therapistId,
    plan: opts.plan,
    months: opts.months,
    modules: opts.modules,
    subscriptionId,
  });

  // A ₹0 Payment records the coupon use (counted toward its limits) or the
  // offer that made the plan free.
  if (opts.priced.coupon || opts.priced.offer) {
    await tx.payment.create({
      data: {
        id: `free_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        userId: opts.userId,
        amount: 0,
        currency: 'INR',
        orderStatus: 'PAID',
        environment: 'none',
        paymentMessage: `No payment needed: ₹0 after ${opts.priced.coupon ? 'coupon' : 'offer'}`,
        paidAt: new Date(),
        planId: opts.plan.id,
        therapistId: opts.therapistId,
        months: opts.months,
        modules: grantedModules,
        subscriptionId,
        requestId: opts.requestId ?? null,
        couponId: opts.priced.coupon?.couponId ?? null,
        couponCode: opts.priced.coupon?.couponCode ?? null,
        offerId: opts.priced.offer?.offerId ?? null,
        offerName: opts.priced.offer?.offerName ?? null,
        discount: opts.priced.discount,
      },
    });
  }

  if (opts.requestId) {
    await tx.subscriptionRequest.update({
      where: { id: opts.requestId },
      data: { modules: grantedModules },
    });
  }
  await closeOpenRequests(tx, opts.therapistId, opts.requestId);
  return { subscription, grantedModules };
}
