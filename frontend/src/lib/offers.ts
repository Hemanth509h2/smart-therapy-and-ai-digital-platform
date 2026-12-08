// Sale offers: automatic discounts an admin runs on plans, custom plans and
// top-ups (backend lib/billing/offers.ts). Catalog plans and top-up packs come
// priced from the server; these helpers price what the therapist builds or
// types (custom plans, custom top-up amounts) with the same rounding. The
// server re-prices every purchase, so this is only the preview.

export type DiscountType = 'PERCENT' | 'FLAT';

export interface OfferView {
  id: string;
  name: string;
  description: string | null;
  type: DiscountType;
  discountValue: number;
  endsAt: string | null;
  topUpKinds: string[];
}

/** A plan's sale price for one term, as GET /api/plans gives it. */
export interface PlanOfferPrice {
  name: string;
  endsAt: string | null;
  discount: number;
  total: number;
}

/** Same as the backend's couponDiscount: rounded percentage, capped at the subtotal. */
export function discountOf(o: { type: DiscountType; discountValue: number }, subtotal: number): number {
  const raw = o.type === 'PERCENT' ? Math.round((subtotal * o.discountValue) / 100) : o.discountValue;
  return Math.max(0, Math.min(raw, subtotal));
}

/** The offer taking the most off `subtotal` (first on a tie), or null. */
export function bestOffer(offers: OfferView[], subtotal: number): { offer: OfferView; discount: number } | null {
  let best: { offer: OfferView; discount: number } | null = null;
  for (const offer of offers) {
    const discount = discountOf(offer, subtotal);
    if (discount > 0 && (!best || discount > best.discount)) best = { offer, discount };
  }
  return best;
}

/** A top-up's price after the best offer for its kind: never below ₹1. */
export function topUpOfferPrice(offers: OfferView[], kind: string, listPrice: number) {
  const best = bestOffer(offers.filter((o) => o.topUpKinds.includes(kind)), listPrice);
  const price = best ? Math.max(Math.min(1, listPrice), listPrice - best.discount) : listPrice;
  return { price, offer: price < listPrice ? best!.offer : null };
}

/** "20% off" / "₹200 off". */
export const offerLabel = (o: { type: DiscountType; discountValue: number }) =>
  o.type === 'PERCENT' ? `${o.discountValue}% off` : `₹${o.discountValue.toLocaleString('en-IN')} off`;

/** "ends 31 Dec" (IST), or '' for an open-ended offer. */
export function offerEnds(endsAt: string | null | undefined): string {
  if (!endsAt) return '';
  // An end at midnight means "through the day before".
  const d = new Date(new Date(endsAt).getTime() - 1);
  return `ends ${d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' })}`;
}
