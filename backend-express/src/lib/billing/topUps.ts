// Top-ups: extra sessions, clients or AI reports a therapist buys on top of
// their plan's limits (decided 2026-12-07).
//
//   SESSIONS, AI_REPORTS  count for the IST calendar month they start in;
//                         they end at 00:00 IST on the 1st, with the plan's own
//                         monthly allowance.
//   CLIENTS               count until the plan's current period ends.
//
// Admins set the packs (TopUpPack: amount + price) on the admin Plans page. A
// pack can only be bought while the therapist's plan has a limit for it: not
// for an unlimited limit, and not when the plan doesn't include the feature at
// all (a limit of 0), so the plan tiers keep their meaning.
//
// Buying: with 'billing.topUpApprovalBeforePayment' off the therapist pays at
// once (POST /api/payments/cashfree/top-up { packId }). With it on they send a
// request (POST /api/top-ups), an admin approves it on Subscriptions, then they
// pay for it ({ topUpId }). Either way the top-up starts only when Cashfree
// reports the order PAID (activatePaidTopUp, called from syncCashfreeOrder).
import { randomUUID } from 'crypto';
import type { Prisma, TopUpKind } from '.prisma/app-client';
import { appDb } from '@/lib/core/db';
// Types only: planLimits.ts imports this file.
import type { PlanLimits } from '@/lib/billing/planLimits';

export const TOP_UP_KINDS: readonly TopUpKind[] = ['SESSIONS', 'CLIENTS', 'AI_REPORTS'];

export function isTopUpKind(v: unknown): v is TopUpKind {
  return typeof v === 'string' && (TOP_UP_KINDS as readonly string[]).includes(v);
}

const UNITS: Record<TopUpKind, [string, string]> = {
  SESSIONS: ['session', 'sessions'],
  CLIENTS: ['client', 'clients'],
  AI_REPORTS: ['AI session report', 'AI session reports'],
};

/** "5 extra sessions", "1 extra client". */
export function topUpLabel(kind: TopUpKind, amount: number): string {
  return `${amount} extra ${UNITS[kind][amount === 1 ? 0 : 1]}`;
}

/** The plan limit a kind adds to. */
export const LIMIT_OF_KIND = {
  SESSIONS: 'maxSessionsPerMonth',
  CLIENTS: 'maxClients',
  AI_REPORTS: 'maxAiReportsPerMonth',
} as const satisfies Record<TopUpKind, keyof Omit<PlanLimits, 'planName'>>;

/** The kind a 402 PLAN_LIMIT_REACHED `limit` field stands for. */
export const KIND_OF_LIMIT = { clients: 'CLIENTS', sessions: 'SESSIONS', aiReports: 'AI_REPORTS' } as const;

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** 00:00 IST on the 1st of next month (see istMonthStart in planLimits.ts). */
export function nextIstMonthStart(now: Date = new Date()): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  // Date.UTC rolls month 12 over into January of the next year.
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + 1, 1) - IST_OFFSET_MS);
}

/**
 * When a top-up of `kind` starting now ends, or null when the therapist has
 * no active plan to add it to.
 */
export async function topUpExpiry(
  db: Pick<Prisma.TransactionClient, 'subscription'>,
  therapistId: string,
  kind: TopUpKind,
  now: Date = new Date()
): Promise<Date | null> {
  const sub = await db.subscription.findFirst({
    where: { therapistId, status: 'ACTIVE', currentPeriodEnd: { gt: now } },
    orderBy: { startedAt: 'desc' },
    select: { currentPeriodEnd: true },
  });
  if (!sub) return null;
  if (kind === 'CLIENTS') return sub.currentPeriodEnd;
  return nextIstMonthStart(now);
}

/** Active top-up totals per therapist and kind (missing = 0). */
export async function activeTopUpTotals(therapistIds: string[], now: Date = new Date()): Promise<Map<string, Record<TopUpKind, number>>> {
  const out = new Map<string, Record<TopUpKind, number>>();
  if (therapistIds.length === 0) return out;
  const rows = await appDb.topUp.groupBy({
    by: ['therapistId', 'kind'],
    where: { therapistId: { in: therapistIds }, status: 'ACTIVE', expiresAt: { gt: now } },
    _sum: { amount: true },
  });
  for (const r of rows) {
    const t = out.get(r.therapistId) ?? { SESSIONS: 0, CLIENTS: 0, AI_REPORTS: 0 };
    t[r.kind] += r._sum.amount ?? 0;
    out.set(r.therapistId, t);
  }
  return out;
}

/**
 * Why a pack of `kind` can't be bought on these limits, or null when it can.
 * `limits` are the plan's own (before top-ups).
 */
export function topUpBlockedReason(limits: PlanLimits | null, kind: TopUpKind): string | null {
  if (!limits) return 'Top-ups add to a plan. Choose a plan on the Plans page first.';
  const max = limits[LIMIT_OF_KIND[kind]];
  if (max == null) return `Your ${limits.planName} plan already has unlimited ${UNITS[kind][1]}.`;
  if (max === 0) return `Your ${limits.planName} plan doesn't include ${UNITS[kind][1]}. Upgrade on the Plans page to use them.`;
  return null;
}

/**
 * Starts the top-up a PAID order bought. Like activatePaidPlan: the
 * conditional update on Payment.topUpId lets exactly one caller (webhook or
 * status check) claim the payment; any failure rolls the claim back.
 * Returns the started TopUp's id, or null when there was nothing to do.
 * `duplicate` is true when the order paid for a request that had already
 * started (a second charge an admin may need to refund).
 */
export async function activatePaidTopUp(orderId: string): Promise<{
  topUpId: string; duplicate: boolean; therapistId: string; label: string; amount: number;
} | null> {
  return appDb.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({ where: { id: orderId } });
    if (!payment?.topUpKind || !payment.topUpAmount || !payment.therapistId || payment.topUpId) return null;

    // Normally the top-up is the approved request this paid for. If that
    // request already started (paid twice, e.g. from two checkouts), this
    // payment starts a second top-up of its own instead: it was paid for, and
    // an admin can refund it. Reusing the id would break the unique claim.
    const request = payment.topUpRequestId
      ? await tx.topUp.findUnique({ where: { id: payment.topUpRequestId }, select: { status: true } })
      : null;
    const useRequest = Boolean(request && request.status !== 'ACTIVE') &&
      (await tx.payment.count({ where: { topUpId: payment.topUpRequestId! } })) === 0;
    // Two such payments activating at the same moment can both pick the
    // request: the unique claim fails one, which then throws and is retried
    // by the next webhook or status check, and takes a fresh id then.
    const topUpId = useRequest ? payment.topUpRequestId! : randomUUID();
    const claimed = await tx.payment.updateMany({ where: { id: orderId, topUpId: null }, data: { topUpId } });
    if (claimed.count === 0) return null;

    const now = new Date();
    // Paid without an active plan (it ended during checkout): the top-up
    // still starts, until the end of the month, so it isn't lost; an admin
    // can refund it.
    const expiresAt = (await topUpExpiry(tx, payment.therapistId, payment.topUpKind, now)) ?? nextIstMonthStart(now);
    const price = Math.round(Number(payment.amount));
    if (useRequest) {
      await tx.topUp.update({
        where: { id: topUpId },
        data: { status: 'ACTIVE', activatedAt: now, expiresAt },
      });
    } else {
      await tx.topUp.create({
        data: {
          id: topUpId,
          therapistId: payment.therapistId,
          packId: payment.topUpPackId,
          kind: payment.topUpKind,
          amount: payment.topUpAmount,
          price,
          status: 'ACTIVE',
          activatedAt: now,
          expiresAt,
        },
      });
    }
    console.log(`[cashfree] order ${orderId} paid — started ${payment.topUpKind} top-up (+${payment.topUpAmount}) for therapist ${payment.therapistId}`);
    return {
      topUpId,
      duplicate: Boolean(payment.topUpRequestId) && !useRequest,
      therapistId: payment.therapistId,
      label: topUpLabel(payment.topUpKind, payment.topUpAmount),
      amount: Number(payment.amount),
    };
  });
}
