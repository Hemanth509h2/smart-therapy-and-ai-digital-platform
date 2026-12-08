// Sale offers: automatic discounts (no code to type) that an admin runs on
// catalog plans, therapist-built custom plans and/or top-ups for a while.
// Admins manage them at /admin/offers.
//
// Pricing rules:
//  - The discount is applied when a purchase is priced, never written into
//    Plan.priceMonthly or a pack's price, so the list price returns when the
//    offer ends (and custom-plan price checks keep matching the rates).
//  - Several live offers on one item: the biggest discount wins.
//  - An offer and a coupon never stack: the bigger discount wins, and on a tie
//    the offer, so no coupon use is spent (lib/billing/purchase.ts).
//  - A plan request keeps the offer it was priced with through approval, even
//    if the offer ends in between (keepOfferId).
//  - Plans may reach ₹0 (activated without Cashfree); a top-up never goes
//    below ₹1, Cashfree's minimum.
import type { CouponType, Offer, TopUpKind } from '.prisma/app-client';
import { appDb } from '@/lib/core/db';
import { couponDiscount } from '@/lib/billing/coupons';
import { TOP_UP_KINDS } from '@/lib/billing/topUps';

/** The fields a therapist's page needs to show and compute an offer. */
export interface OfferView {
  id: string;
  name: string;
  description: string | null;
  type: CouponType;
  discountValue: number;
  endsAt: Date | null;
  topUpKinds: TopUpKind[];
}

export const offerView = (o: Offer): OfferView => ({
  id: o.id,
  name: o.name,
  description: o.description,
  type: o.type,
  discountValue: o.discountValue,
  endsAt: o.endsAt,
  topUpKinds: o.topUpKinds,
});

/**
 * Offers running now, plus `keepOfferId` whatever its state (a request priced
 * with it before it ended or was switched off still gets it).
 */
export async function liveOffers(keepOfferId?: string | null): Promise<Offer[]> {
  const now = new Date();
  const running = {
    isActive: true,
    AND: [
      { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
      { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
    ],
  };
  return appDb.offer.findMany({
    where: keepOfferId ? { OR: [running, { id: keepOfferId }] } : running,
    orderBy: { createdAt: 'asc' },
  });
}

type PlanLike = { id: string; priceMonthly: number; ownerTherapistId: string | null };

export function offerAppliesToPlan(o: Offer, plan: PlanLike): boolean {
  if (plan.priceMonthly <= 0) return false;
  if (plan.ownerTherapistId) return o.appliesToCustomPlans;
  return o.appliesToPlans && (o.planIds.length === 0 || o.planIds.includes(plan.id));
}

export const offerAppliesToTopUp = (o: Offer, kind: TopUpKind) => o.topUpKinds.includes(kind);

/** The offer giving the most off `subtotal` (first one on a tie), or null when none gives anything. */
export function bestOffer(offers: Offer[], subtotal: number): { offer: Offer; discount: number } | null {
  let best: { offer: Offer; discount: number } | null = null;
  for (const offer of offers) {
    const discount = couponDiscount(offer, subtotal);
    if (discount > 0 && (!best || discount > best.discount)) best = { offer, discount };
  }
  return best;
}

export function bestPlanOffer(offers: Offer[], plan: PlanLike, subtotal: number) {
  return bestOffer(offers.filter((o) => offerAppliesToPlan(o, plan)), subtotal);
}

/**
 * A top-up's price after the best offer for its kind: never below ₹1 (or the
 * list price, if that is lower). `discount` is what was actually taken off.
 */
export function priceTopUpWithOffers(offers: Offer[], kind: TopUpKind, listPrice: number) {
  const best = bestOffer(offers.filter((o) => offerAppliesToTopUp(o, kind)), listPrice);
  if (!best) return { price: listPrice, discount: 0, offer: null };
  const price = Math.max(Math.min(1, listPrice), listPrice - best.discount);
  const discount = listPrice - price;
  return discount > 0 ? { price, discount, offer: best.offer } : { price: listPrice, discount: 0, offer: null };
}

/** For a plan card: the offer price at each term the therapist can pick. */
export function planOfferPrices(offers: Offer[], plan: PlanLike, terms: readonly number[]) {
  const out: Record<number, { name: string; endsAt: Date | null; discount: number; total: number }> = {};
  for (const months of terms) {
    const subtotal = plan.priceMonthly * months;
    const best = bestPlanOffer(offers, plan, subtotal);
    if (best) out[months] = { name: best.offer.name, endsAt: best.offer.endsAt, discount: best.discount, total: subtotal - best.discount };
  }
  return Object.keys(out).length ? out : null;
}

// ---- admin create / edit -------------------------------------------------------

/**
 * Validates an admin create/edit body. `partial` (PATCH) only checks the
 * fields present. Returns Prisma data or an error message.
 */
export function parseOfferBody(body: any, partial = false): Record<string, any> | string {
  const data: Record<string, any> = {};
  const has = (k: string) => body[k] !== undefined;

  if (!partial || has('name')) {
    const name = String(body.name ?? '').trim();
    if (name.length < 2 || name.length > 60) return 'Name must be 2–60 characters.';
    data.name = name;
  }
  if (has('description')) {
    const d = String(body.description ?? '').trim();
    if (d.length > 200) return 'Description must be at most 200 characters.';
    data.description = d || null;
  }
  if (!partial || has('type')) {
    const type = String(body.type || 'PERCENT') as CouponType;
    if (type !== 'PERCENT' && type !== 'FLAT') return 'Type must be PERCENT or FLAT.';
    data.type = type;
  }
  if (!partial || has('discountValue')) {
    const v = Number(body.discountValue);
    if (!Number.isInteger(v) || v < 1 || v > 10_00_000) return 'Discount must be a whole number of at least 1.';
    data.discountValue = v;
  }
  if (has('appliesToPlans')) data.appliesToPlans = Boolean(body.appliesToPlans);
  if (has('appliesToCustomPlans')) data.appliesToCustomPlans = Boolean(body.appliesToCustomPlans);
  if (has('planIds')) {
    if (!Array.isArray(body.planIds)) return 'planIds must be a list.';
    data.planIds = Array.from(new Set(body.planIds.map(String))).slice(0, 100);
  }
  if (has('topUpKinds')) {
    if (!Array.isArray(body.topUpKinds)) return 'topUpKinds must be a list.';
    const kinds = Array.from(new Set(body.topUpKinds.map(String)));
    if (kinds.some((k) => !(TOP_UP_KINDS as readonly unknown[]).includes(k))) return 'Unknown top-up kind.';
    data.topUpKinds = kinds;
  }
  if (has('isActive')) data.isActive = Boolean(body.isActive);
  for (const k of ['startsAt', 'endsAt'] as const) {
    if (!has(k)) continue;
    if (body[k] === null || body[k] === '') {
      data[k] = null;
      continue;
    }
    const d = new Date(body[k]);
    if (Number.isNaN(d.getTime())) return `${k === 'startsAt' ? 'Start' : 'End'} date is not valid.`;
    data[k] = d;
  }
  return data;
}

/** Cross-field checks once a create/edit is merged with what's stored. */
export function checkOffer(o: {
  type: CouponType;
  discountValue: number;
  startsAt: Date | null;
  endsAt: Date | null;
  appliesToPlans: boolean;
  appliesToCustomPlans: boolean;
  topUpKinds: TopUpKind[];
}) {
  if (o.type === 'PERCENT' && o.discountValue > 100) return 'A percentage discount must be 1–100%.';
  if (o.startsAt && o.endsAt && o.endsAt <= o.startsAt) return 'The end must be after the start.';
  if (!o.appliesToPlans && !o.appliesToCustomPlans && o.topUpKinds.length === 0) {
    return 'Choose what the offer applies to: plans, custom plans or top-ups.';
  }
  return null;
}
