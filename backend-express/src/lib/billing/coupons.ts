// Coupon (discount code) rules for paid plan checkout. Admins manage coupons
// at /admin/coupons; therapists enter a code in the plan checkout dialog.
// A coupon with a therapistId is personal: only that therapist can redeem it.
// A coupon with an email is personal too, for whoever's account has that email,
// so it can be made before the professional signs up.
//
// A redemption is a PAID Payment with the coupon attached (a ₹0 purchase gets
// a PAID ₹0 Payment too). A request an admin approved but that isn't paid yet
// holds a use as well, so approvals can't promise more uses than a code has.
// Pending checkouts don't count: two therapists paying at the same moment can
// both get the last use of a limited code — acceptable for discount codes, and
// an abandoned checkout never burns a use. A ₹0 purchase, which activates at
// once, re-checks the limits under a row lock on the coupon inside its
// activation transaction (lockAndRecheckCoupon), so parallel ₹0 checkouts
// can't overrun them.
//
// An email-bound coupon only matches a VERIFIED email: the caller's Firebase
// token must carry email_verified (or, when no token for the therapist is at
// hand, e.g. an admin approving their request, Firebase must report the
// account's email verified). Otherwise anyone could sign up with someone
// else's address and claim their personal code.
import type { Coupon, CouponType, Plan, Prisma } from '.prisma/app-client';
import { appDb } from '@/lib/core/db';
import { adminAuth } from '@/lib/core/firebaseAdmin';
import { PublicError } from '@/lib/http/apiError';

export const MAX_CODE_LENGTH = 32;

export const normalizeCode = (code: unknown) =>
  String(code ?? '').trim().toUpperCase().replace(/\s+/g, '');

export const normalizeEmail = (email: unknown) => String(email ?? '').trim().toLowerCase();

/**
 * The verified email from a requireAuth() result, lower-case: null when the
 * token's email is missing or not verified, undefined when there is no token
 * to read (the dev AUTH_DISABLED bypass), which makes applyCoupon ask Firebase.
 */
export function verifiedEmailOf(auth: { decoded?: { email?: string; email_verified?: boolean } | null }): string | null | undefined {
  if (!auth.decoded) return undefined;
  return auth.decoded.email && auth.decoded.email_verified === true ? normalizeEmail(auth.decoded.email) : null;
}

/** The therapist's account email, lower-case, only if Firebase reports it verified; '' otherwise. */
async function therapistVerifiedEmail(therapistId: string) {
  const t = await appDb.profileTherapist.findUnique({ where: { id: therapistId }, select: { userId: true } });
  if (!t) return '';
  try {
    const user = await adminAuth().getUser(t.userId);
    return user.emailVerified && user.email ? normalizeEmail(user.email) : '';
  } catch {
    // Unknown user or Firebase unreachable: treat as unverified (fail closed).
    return '';
  }
}

/**
 * Rupees off an order of `subtotal`, at most the whole order. A ₹0 total skips
 * Cashfree; any other total is a whole number of rupees, so at least its ₹1
 * minimum.
 */
export function couponDiscount(coupon: Pick<Coupon, 'type' | 'discountValue'>, subtotal: number) {
  const raw =
    coupon.type === 'PERCENT'
      ? Math.round((subtotal * coupon.discountValue) / 100)
      : coupon.discountValue;
  return Math.max(0, Math.min(raw, subtotal));
}

/**
 * Checks `code` against a purchase of `plan` for `months` by `therapistId`.
 * Returns the coupon and the priced order, or a message to show the therapist.
 */
export async function applyCoupon(
  code: unknown,
  opts: {
    plan: Plan;
    months: number;
    therapistId: string;
    excludeRequestId?: string;
    /** From verifiedEmailOf(auth) when the therapist themself is the caller. */
    verifiedEmail?: string | null;
  }
): Promise<
  | { ok: true; coupon: Coupon; subtotal: number; discount: number; total: number }
  | { ok: false; error: string }
> {
  const normalized = normalizeCode(code);
  if (!normalized) return { ok: false, error: 'Enter a coupon code.' };

  const coupon = await appDb.coupon.findUnique({ where: { code: normalized } });
  const now = new Date();
  // Someone else's personal code (or an email-bound one whose email isn't
  // verified) reads as unknown, so its existence isn't revealed.
  const notYours =
    (!!coupon?.therapistId && coupon.therapistId !== opts.therapistId) ||
    (!!coupon?.email &&
      coupon.email !==
        (opts.verifiedEmail !== undefined ? opts.verifiedEmail : await therapistVerifiedEmail(opts.therapistId)));
  if (!coupon || notYours || !coupon.isActive || (coupon.startsAt && coupon.startsAt > now)) {
    return { ok: false, error: 'That coupon code is not valid.' };
  }
  if (coupon.expiresAt && coupon.expiresAt <= now) {
    return { ok: false, error: 'That coupon has expired.' };
  }
  if (coupon.planIds.length && !coupon.planIds.includes(opts.plan.id)) {
    return { ok: false, error: `That coupon can't be used for the ${opts.plan.name} plan.` };
  }
  if (opts.months < coupon.minMonths) {
    return { ok: false, error: `That coupon needs a term of at least ${coupon.minMonths} months.` };
  }
  if (coupon.maxMonths != null && opts.months > coupon.maxMonths) {
    return {
      ok: false,
      error: coupon.maxMonths === 1 ? 'That coupon only works for monthly billing.' : `That coupon works for terms of up to ${coupon.maxMonths} months.`,
    };
  }

  const limit = await couponLimitReached(appDb, coupon, opts.therapistId, opts.excludeRequestId);
  if (limit) return { ok: false, error: limit };

  const subtotal = opts.plan.priceMonthly * opts.months;
  const discount = couponDiscount(coupon, subtotal);
  return { ok: true, coupon, subtotal, discount, total: subtotal - discount };
}

type CouponDb = Pick<Prisma.TransactionClient, 'payment' | 'subscriptionRequest'>;

/**
 * The message to show when `coupon` has no uses left overall or for this
 * therapist, else null. Uses = PAID payments with the coupon plus approved
 * requests still waiting for payment (except `excludeRequestId`, the request
 * being priced or paid).
 */
async function couponLimitReached(
  db: CouponDb,
  coupon: Pick<Coupon, 'id' | 'maxRedemptions' | 'oncePerTherapist'>,
  therapistId: string,
  excludeRequestId?: string | null
): Promise<string | null> {
  const held = { couponId: coupon.id, status: 'AWAITING_PAYMENT' as const, ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}) };
  const [paid, heldByApprovals, paidByTherapist, heldForTherapist] = await Promise.all([
    coupon.maxRedemptions != null
      ? db.payment.count({ where: { couponId: coupon.id, orderStatus: 'PAID' } })
      : Promise.resolve(0),
    coupon.maxRedemptions != null ? db.subscriptionRequest.count({ where: held }) : Promise.resolve(0),
    coupon.oncePerTherapist
      ? db.payment.count({ where: { couponId: coupon.id, orderStatus: 'PAID', therapistId } })
      : Promise.resolve(0),
    coupon.oncePerTherapist
      ? db.subscriptionRequest.count({ where: { ...held, therapistId } })
      : Promise.resolve(0),
  ]);
  if (coupon.maxRedemptions != null && paid + heldByApprovals >= coupon.maxRedemptions) {
    return 'That coupon has been fully used.';
  }
  if (paidByTherapist + heldForTherapist > 0) return "You've already used that coupon.";
  return null;
}

/**
 * Run inside the transaction that records a coupon use (a ₹0 activation),
 * before writing it. Locks the coupon row (SELECT … FOR UPDATE), so parallel
 * activations with the same code queue here, then re-counts its uses: each
 * waiter sees the uses committed before it (READ COMMITTED takes a fresh
 * snapshot per statement). Throws a PublicError (409) when no use is left,
 * which rolls the transaction back.
 */
export async function lockAndRecheckCoupon(
  tx: Prisma.TransactionClient,
  couponId: string,
  therapistId: string,
  excludeRequestId?: string | null
) {
  const rows = await tx.$queryRaw<{ id: string; maxRedemptions: number | null; oncePerTherapist: boolean; isActive: boolean }[]>`
    SELECT "id", "maxRedemptions", "oncePerTherapist", "isActive" FROM "Coupon" WHERE "id" = ${couponId} FOR UPDATE`;
  const coupon = rows[0];
  if (!coupon || !coupon.isActive) throw new PublicError('That coupon code is not valid any more.', 409);
  const limit = await couponLimitReached(tx, coupon, therapistId, excludeRequestId);
  if (limit) throw new PublicError(limit, 409);
}

/**
 * Validates an admin create/edit body. `partial` (PATCH) only checks the
 * fields present. Returns Prisma data or an error message.
 */
export function parseCouponBody(body: any, partial = false): Record<string, any> | string {
  const data: Record<string, any> = {};
  const has = (k: string) => body[k] !== undefined;

  if (!partial || has('code')) {
    const code = normalizeCode(body.code);
    if (!/^[A-Z0-9_-]{3,}$/.test(code) || code.length > MAX_CODE_LENGTH) {
      return `Code must be 3–${MAX_CODE_LENGTH} letters, numbers, - or _.`;
    }
    data.code = code;
  }
  if (has('description')) data.description = String(body.description ?? '').trim() || null;

  if (!partial || has('type')) {
    const type = String(body.type || 'PERCENT') as CouponType;
    if (type !== 'PERCENT' && type !== 'FLAT') return 'Type must be PERCENT or FLAT.';
    data.type = type;
  }
  if (!partial || has('discountValue')) {
    const v = Number(body.discountValue);
    if (!Number.isInteger(v) || v < 1) return 'Discount must be a whole number of at least 1.';
    data.discountValue = v;
  }
  if (has('planIds')) {
    if (!Array.isArray(body.planIds)) return 'planIds must be a list.';
    data.planIds = Array.from(new Set(body.planIds.map(String)));
  }
  if (has('minMonths')) {
    const v = Number(body.minMonths);
    if (!Number.isInteger(v) || v < 1 || v > 36) return 'Minimum term must be 1–36 months.';
    data.minMonths = v;
  }
  if (has('maxMonths')) {
    const v = body.maxMonths;
    if (v === null || v === '') data.maxMonths = null;
    else if (!Number.isInteger(Number(v)) || Number(v) < 1 || Number(v) > 36) return 'Longest term must be 1–36 months, or blank for no limit.';
    else data.maxMonths = Number(v);
  }
  if (data.minMonths != null && data.maxMonths != null && data.maxMonths < data.minMonths) {
    return 'Longest term must be at least the minimum term.';
  }
  if (has('maxRedemptions')) {
    const v = body.maxRedemptions;
    if (v === null || v === '') data.maxRedemptions = null;
    else if (!Number.isInteger(Number(v)) || Number(v) < 1) return 'Usage limit must be at least 1, or blank for unlimited.';
    else data.maxRedemptions = Number(v);
  }
  if (has('oncePerTherapist')) data.oncePerTherapist = Boolean(body.oncePerTherapist);
  if (has('therapistId')) data.therapistId = body.therapistId ? String(body.therapistId) : null;
  if (has('email')) {
    const email = normalizeEmail(body.email);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'Enter a valid email address.';
    data.email = email || null;
  }
  // A code is for one professional or one email, never both.
  if (data.therapistId) data.email = null;
  else if (data.email) data.therapistId = null;
  if (has('isActive')) data.isActive = Boolean(body.isActive);
  for (const k of ['startsAt', 'expiresAt'] as const) {
    if (!has(k)) continue;
    if (body[k] === null || body[k] === '') {
      data[k] = null;
      continue;
    }
    const d = new Date(body[k]);
    if (Number.isNaN(d.getTime())) return `${k === 'startsAt' ? 'Start' : 'Expiry'} date is not valid.`;
    data[k] = d;
  }
  return data;
}

/** Cross-field checks once a create/edit is merged with what's stored. */
export function checkCoupon(c: { type: CouponType; discountValue: number; startsAt: Date | null; expiresAt: Date | null }) {
  if (c.type === 'PERCENT' && c.discountValue > 100) {
    return 'A percentage discount must be 1–100%.';
  }
  if (c.startsAt && c.expiresAt && c.expiresAt <= c.startsAt) return 'Expiry must be after the start date.';
  return null;
}
