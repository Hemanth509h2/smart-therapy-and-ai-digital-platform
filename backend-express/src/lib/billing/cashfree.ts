// Cashfree Payment Gateway (PG) REST client.
// Docs: https://www.cashfree.com/docs/payments/online/web/redirect
//       https://www.cashfree.com/docs/api-reference/payments/latest/overview
//       https://www.cashfree.com/docs/payments/online/webhooks/signature-verification
//
// The secret key stays on the server. The browser only ever receives the
// short-lived payment_session_id, which it hands to Cashfree's JS checkout.

import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { appDb } from '@/lib/core/db';
import { activatePlan } from '@/lib/billing/subscriptions';
import { closeOpenRequests } from '@/lib/billing/purchase';
import { alertAdmins, deliver, notify } from '@/lib/email/notify';
import { paymentFailedEmail, paymentReceiptEmail, topUpFailedEmail, topUpReceiptEmail } from '@/lib/email/templates';
import { duplicatePaymentAlert, paymentAlert, topUpPaymentAlert } from '@/lib/email/templates';
import { activatePaidTopUp, topUpLabel } from '@/lib/billing/topUps';
import type { TopUpKind } from '.prisma/app-client';
import { emailForUser, therapistContact } from '@/lib/email/recipients';

const API_VERSION = '2026-01-01';

export type CashfreeEnv = 'sandbox' | 'production';

export function cashfreeEnv(): CashfreeEnv {
  return process.env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox';
}

function baseUrl() {
  return cashfreeEnv() === 'production'
    ? 'https://api.cashfree.com/pg'
    : 'https://sandbox.cashfree.com/pg';
}

export function cashfreeConfigured() {
  return Boolean(process.env.CASHFREE_APP_ID && process.env.CASHFREE_SECRET_KEY);
}

// Per-request limit for Cashfree API calls. server.ts's undici timeouts don't
// apply on Vercel (api/index.js loads the app without server.ts), so every
// call carries its own; a hung call would otherwise hold the function until
// its maxDuration. Override with CASHFREE_TIMEOUT_MS.
const CASHFREE_TIMEOUT_MS = Number(process.env.CASHFREE_TIMEOUT_MS) || 15_000;

export async function cashfreeRequest<T = any>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${baseUrl()}${path}`, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(CASHFREE_TIMEOUT_MS),
    headers: {
      'Content-Type': 'application/json',
      'x-api-version': API_VERSION,
      'x-client-id': process.env.CASHFREE_APP_ID || '',
      'x-client-secret': process.env.CASHFREE_SECRET_KEY || '',
      ...init?.headers,
    },
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err: any = new Error(data?.message || `Cashfree request failed (${res.status})`);
    err.status = res.status;
    err.details = data;
    throw err;
  }
  return data as T;
}

/**
 * Records a Payment row, then creates the matching Cashfree order and returns
 * what the browser checkout needs. The row is written first so a webhook can
 * never arrive for an order we have no row for; it is removed again if
 * Cashfree rejects the order.
 */
export async function createCashfreeOrder(opts: {
  prefix: string; // order_id prefix, e.g. 'test' or 'sub'
  uid: string;
  amount: number; // INR
  phone: string; // 10 digits
  customerName?: string;
  customerEmail?: string | null;
  returnUrl?: string;
  note?: string;
  plan?: { planId: string; therapistId: string; months: number; modules: string[]; requestId?: string };
  /** A top-up purchase (lib/billing/topUps.ts); topUpRequestId when paying for an approved request. */
  topUp?: { therapistId: string; topUpKind: TopUpKind; topUpAmount: number; topUpPackId?: string | null; topUpRequestId?: string };
  coupon?: { couponId: string; couponCode: string; discount: number };
  /** The sale offer that priced it (never together with a coupon). */
  offer?: { offerId: string; offerName: string; discount: number };
}) {
  // customer_id: 3-50 alphanumerics. order_id: 3-45 of [A-Za-z0-9_-].
  const customerId = `u${opts.uid.replace(/[^A-Za-z0-9]/g, '')}`.slice(0, 50).padEnd(3, '0');
  const orderId = `${opts.prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const amount = Math.round(opts.amount * 100) / 100;

  await appDb.payment.create({
    data: {
      id: orderId,
      userId: opts.uid,
      amount,
      currency: 'INR',
      orderStatus: 'ACTIVE',
      environment: cashfreeEnv(),
      ...(opts.plan ?? {}),
      ...(opts.topUp ?? {}),
      ...(opts.coupon ?? {}),
      ...(opts.offer ?? {}),
    },
  });

  let order: any;
  try {
    order = await cashfreeRequest('/orders', {
      method: 'POST',
      body: JSON.stringify({
        order_id: orderId,
        order_amount: amount,
        order_currency: 'INR',
        customer_details: {
          customer_id: customerId,
          customer_phone: opts.phone,
          customer_name: opts.customerName || undefined,
          customer_email: opts.customerEmail || undefined,
        },
        order_meta: {
          return_url: opts.returnUrl ? `${opts.returnUrl}?order_id=${orderId}` : undefined,
          // Optional per-order webhook URL (must be https). Otherwise the
          // endpoint registered in the Cashfree dashboard is used.
          notify_url: process.env.CASHFREE_NOTIFY_URL || undefined,
        },
        order_note: opts.note,
      }),
    });
  } catch (err) {
    await appDb.payment.delete({ where: { id: orderId } }).catch(() => {});
    throw err;
  }

  return {
    orderId: order.order_id as string,
    paymentSessionId: order.payment_session_id as string,
    orderStatus: order.order_status as string,
    environment: cashfreeEnv(),
  };
}

/**
 * Webhook signature: Base64(HMAC-SHA256(timestamp + rawBody, secretKey)).
 * Must be computed over the raw body text — re-serialising parsed JSON can
 * change numbers like 170.00 -> 170 and break the signature.
 */
export function verifyCashfreeSignature(rawBody: string, timestamp: string | null, signature: string | null) {
  const secret = process.env.CASHFREE_SECRET_KEY;
  if (!secret || !timestamp || !signature) return false;
  const expected = createHmac('sha256', secret).update(timestamp + rawBody).digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Re-reads the order (and its latest payment attempt) from Cashfree and
 * stores it. Cashfree is the source of truth, so this is safe to call any
 * number of times, in any order — duplicate or out-of-order webhooks and
 * browser polls all converge on the same row. A PAID order is never downgraded.
 */
export async function syncCashfreeOrder(orderId: string, opts: { fromWebhook?: boolean } = {}) {
  const id = encodeURIComponent(orderId);
  const [order, payments] = await Promise.all([
    cashfreeRequest(`/orders/${id}`),
    cashfreeRequest<any[]>(`/orders/${id}/payments`).catch(() => [] as any[]),
  ]);

  // Prefer the successful attempt; otherwise the most recent one.
  const sorted = [...payments].sort(
    (x, y) => new Date(y.payment_time || 0).getTime() - new Date(x.payment_time || 0).getTime()
  );
  const latest = sorted.find((p) => p.payment_status === 'SUCCESS') || sorted[0];

  const existing = await appDb.payment.findUnique({ where: { id: orderId } });
  if (existing) {
    const orderStatus = existing.orderStatus === 'PAID' ? 'PAID' : order.order_status;

    // A newly seen failed or abandoned attempt (a new cf_payment_id, or a new
    // status for the same one) gets one email. The conditional update is the
    // claim: when the webhook and a browser poll see it at the same moment,
    // only one of them changes the row and sends.
    let failedAttempt = false;
    if (
      latest && orderStatus !== 'PAID' && (existing.planId || existing.topUpKind) &&
      (latest.payment_status === 'FAILED' || latest.payment_status === 'USER_DROPPED') &&
      !(existing.paymentStatus === latest.payment_status && existing.cfPaymentId === String(latest.cf_payment_id))
    ) {
      const claim = await appDb.payment.updateMany({
        where: { id: orderId, paymentStatus: existing.paymentStatus, cfPaymentId: existing.cfPaymentId },
        data: { paymentStatus: latest.payment_status, cfPaymentId: String(latest.cf_payment_id) },
      });
      failedAttempt = claim.count === 1;
    }

    // Only a PAID result may write over the row unconditionally. Anything else
    // is written only while the row is still not PAID: a browser poll that
    // read the order before the webhook marked it PAID must not take it back
    // to ACTIVE (that would also free a coupon use, which counts PAID rows).
    await appDb.payment.updateMany({
      where: orderStatus === 'PAID' ? { id: orderId } : { id: orderId, orderStatus: { not: 'PAID' } },
      data: {
        orderStatus,
        cfPaymentId: latest ? String(latest.cf_payment_id) : existing.cfPaymentId,
        paymentStatus: latest?.payment_status ?? existing.paymentStatus,
        paymentMethod: latest?.payment_group ?? existing.paymentMethod,
        paymentMessage: latest?.payment_message ?? existing.paymentMessage,
        paidAt:
          existing.paidAt ??
          (orderStatus === 'PAID'
            ? new Date(latest?.payment_completion_time || latest?.payment_time || Date.now())
            : null),
        ...(opts.fromWebhook ? { lastWebhookAt: new Date() } : {}),
      },
    });
    if (orderStatus === 'PAID') {
      // Only activate what was actually paid for: the order Cashfree holds
      // must have the amount and currency we stored when creating it. Orders
      // are created server-side, so a mismatch means something is wrong; it is
      // logged and left for an admin instead of granting the plan.
      const paidAmount = Math.round(Number(order.order_amount) * 100);
      const expectedAmount = Math.round(Number(existing.amount) * 100);
      if (paidAmount === expectedAmount && order.order_currency === existing.currency) {
        // An order buys a plan or a top-up; each activation is a no-op for the other.
        let activated = await activatePaidPlan(orderId);
        if (!activated) {
          const topUp = await activatePaidTopUp(orderId);
          activated = Boolean(topUp);
          if (topUp?.duplicate) {
            await alertDuplicatePayment(orderId, topUp.therapistId, `${topUp.label} top-up`, topUp.amount,
              'The top-up request this order paid for had already started, so a second top-up was started for it.');
          }
        }
        // deliver() caps the wait, so slow SMTP can't hold up the webhook's 200.
        if (activated) await deliver(sendPaymentEmails(orderId, true));
      } else {
        console.error(
          `[cashfree] order ${orderId} is PAID but does not match the stored order ` +
            `(amount ${order.order_amount} ${order.order_currency} vs ${existing.amount} ${existing.currency}); nothing activated`
        );
      }
    }
    if (failedAttempt) await deliver(sendPaymentEmails(orderId, false));
  }

  return { order, payments, existing };
}

/**
 * Activates the plan a PAID order bought. Safe to call repeatedly and
 * concurrently (webhook + browser status check): the conditional update on
 * subscriptionId lets exactly one caller claim the payment; everyone else
 * sees count 0 and returns. Any failure rolls the claim back, so the next
 * webhook retry or status check tries again.
 */
async function activatePaidPlan(orderId: string): Promise<boolean> {
  const result = await appDb.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({ where: { id: orderId } });
    if (!payment?.planId || !payment.therapistId || !payment.months || payment.subscriptionId) return null;

    const subscriptionId = randomUUID();
    const claimed = await tx.payment.updateMany({
      where: { id: orderId, subscriptionId: null },
      data: { subscriptionId },
    });
    if (claimed.count === 0) return null;

    // Honour the purchase even if the plan was deactivated after checkout.
    const plan = await tx.plan.findUnique({ where: { id: payment.planId } });
    if (!plan) throw new Error(`Plan ${payment.planId} for paid order ${orderId} no longer exists`);

    // Two orders for one purchase (a double click, or a second checkout after
    // closing the first) can both be paid. The money is taken either way, so
    // the payment is still honoured below, but admins are told so they can
    // refund. For an approved request, only the first payment moves it from
    // AWAITING_PAYMENT (the conditional update is the claim; a concurrent one
    // waits on the row lock and then sees APPROVED).
    let duplicate: string | null = null;
    if (payment.requestId) {
      const { count } = await tx.subscriptionRequest.updateMany({
        where: { id: payment.requestId, status: 'AWAITING_PAYMENT' },
        data: { status: 'APPROVED', modules: payment.modules },
      });
      if (count === 0) {
        duplicate = 'The plan request this order paid for had already been paid for or closed.';
        await tx.subscriptionRequest.updateMany({
          where: { id: payment.requestId },
          data: { status: 'APPROVED', modules: payment.modules },
        });
      }
    } else {
      const recent = await tx.payment.count({
        where: {
          id: { not: orderId },
          therapistId: payment.therapistId,
          planId: payment.planId,
          orderStatus: 'PAID',
          subscriptionId: { not: null },
          paidAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
        },
      });
      if (recent > 0) duplicate = 'Another payment for the same plan by this therapist was activated in the last hour.';
    }

    await activatePlan(tx, {
      therapistId: payment.therapistId,
      plan,
      months: payment.months,
      modules: payment.modules,
      subscriptionId,
    });

    // Close any other open request, so approving it later can't replace the
    // plan that was just paid for.
    await closeOpenRequests(tx, payment.therapistId, payment.requestId);
    console.log(`[cashfree] order ${orderId} paid — activated ${plan.name} for therapist ${payment.therapistId}`);
    return { duplicate, therapistId: payment.therapistId, what: `${plan.name} plan`, amount: Number(payment.amount) };
  });
  if (!result) return false;
  if (result.duplicate) await alertDuplicatePayment(orderId, result.therapistId, result.what, result.amount, result.duplicate);
  return true;
}

/** Emails admins about a payment that may be a second charge. Never throws. */
export async function alertDuplicatePayment(orderId: string, therapistId: string, what: string, amount: number, reason: string) {
  console.warn(`[cashfree] order ${orderId}: possible duplicate payment (${reason})`);
  try {
    const contact = await therapistContact(therapistId);
    await deliver(alertAdmins('billing', duplicatePaymentAlert({
      therapistName: contact?.fullName ?? 'A therapist', what, amount, orderId, reason,
    })));
  } catch (e) {
    console.error(`[cashfree] duplicate payment alert for ${orderId} not sent`, e);
  }
}

/**
 * Receipt (or "payment not completed") to the payer, plus an admin alert.
 * Called only by the one caller that claimed the activation or the failed
 * attempt, so each goes out once. Never throws.
 */
async function sendPaymentEmails(orderId: string, ok: boolean) {
  try {
    const payment = await appDb.payment.findUnique({ where: { id: orderId } });
    if (payment?.topUpKind && payment.topUpAmount) {
      const [contact, payerEmail, topUp] = await Promise.all([
        therapistContact(payment.therapistId),
        emailForUser(payment.userId),
        payment.topUpId ? appDb.topUp.findUnique({ where: { id: payment.topUpId }, select: { expiresAt: true } }) : null,
      ]);
      const label = topUpLabel(payment.topUpKind, payment.topUpAmount);
      const amount = Number(payment.amount);
      const to = payerEmail ?? contact?.email;
      await Promise.all([
        ok
          ? notify('billing', to, topUpReceiptEmail({
              firstName: contact?.firstName, label, amount, orderId: payment.id,
              paidAt: payment.paidAt ?? new Date(), expiresAt: topUp?.expiresAt ?? null,
            }))
          : notify('billing', to, topUpFailedEmail({ firstName: contact?.firstName, label, amount, orderId: payment.id })),
        alertAdmins('billing', topUpPaymentAlert({ ok, therapistName: contact?.fullName ?? 'A therapist', label, amount, orderId: payment.id })),
      ]);
      return;
    }
    if (!payment?.planId) return;
    const [plan, contact, payerEmail, subscription] = await Promise.all([
      appDb.plan.findUnique({ where: { id: payment.planId }, select: { name: true } }),
      therapistContact(payment.therapistId),
      emailForUser(payment.userId),
      payment.subscriptionId
        ? appDb.subscription.findUnique({ where: { id: payment.subscriptionId }, select: { currentPeriodEnd: true } })
        : null,
    ]);
    const planName = plan?.name ?? 'STAAD';
    const amount = Number(payment.amount);
    const to = payerEmail ?? contact?.email;
    await Promise.all([
      ok
        ? notify('billing', to, paymentReceiptEmail({
            firstName: contact?.firstName,
            planName,
            months: payment.months ?? 1,
            amount,
            discount: payment.discount != null ? Number(payment.discount) : null,
            couponCode: payment.couponCode,
            offerName: payment.offerName,
            orderId: payment.id,
            paidAt: payment.paidAt ?? new Date(),
            periodEnd: subscription?.currentPeriodEnd ?? null,
          }))
        : notify('billing', to, paymentFailedEmail({ firstName: contact?.firstName, planName, amount, orderId: payment.id })),
      alertAdmins('billing', paymentAlert({ ok, therapistName: contact?.fullName ?? 'A therapist', planName, amount, orderId: payment.id })),
    ]);
  } catch (e) {
    console.error('[cashfree] payment email', e instanceof Error ? e.name : typeof e);
  }
}
