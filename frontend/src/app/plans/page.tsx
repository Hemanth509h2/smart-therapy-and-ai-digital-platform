'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useAuthStore } from '@/store/useAuthStore';
import { usePracticeData, useTherapistGuard } from '@/hooks/usePracticeData';
import { StaadShell } from '@/components/staad/Shell';
import { TopBar } from '@/components/staad/TopBar';
import { Btn, Chips, Notch, Section, SkeletonCard, cx } from '@/components/staad/parts';
import { IconArrowRightXs, IconTick } from '@/components/staad/icons';
import { DsDialog, toast } from '@/components/practice/ui';
import { useErrorToast } from '@/components/practice/useErrorToast';
import { ALL_MODULE_IDS, MODULE_CATEGORIES, resolveAllowedModuleIds } from '@/lib/modules';
import { fmtDate } from '@/lib/practice';
import { apiFetch, apiFetchCached, clearApiCache } from '@/lib/api';
import { apiErrorMessage, caughtErrorMessage, toastApiError } from '@/lib/apiError';
import { openCashfreeCheckout } from '@/lib/cashfree';
import { TopUpsCard } from '@/components/billing/TopUpsCard';
import { CalendarX, RefreshCcwDot, ShieldCheck, Tag } from 'lucide-react';
import { CurrentPlanHero } from '@/components/billing/CurrentPlanHero';
import { offerEnds, type PlanOfferPrice } from '@/lib/offers';
import { PlanContactAdmin } from '@/components/billing/PlanContactAdmin';

interface Plan {
  id: string;
  name: string;
  description: string | null;
  priceMonthly: number;
  durationMonths: number;
  toolQuota: number | null;
  features?: string[];
  maxClients?: number | null;
  maxSessionsPerMonth?: number | null;
  maxAiReportsPerMonth?: number | null;
  maxSttMinutesPerMonth?: number | null;
  ttsIncluded?: boolean;
  /** Set when an admin made this plan just for this professional. */
  ownerTherapistId?: string | null;
  /** Running sale price per term (months → price), or null. */
  offer?: Record<string, PlanOfferPrice> | null;
}
interface Current {
  planName: string;
  priceMonthly: number;
  toolQuota: number | null;
  status: string;
  months: number;
  startedAt: string;
  currentPeriodEnd: string;
  renewed: boolean;
  renewalCount: number;
  moduleAccess: string[];
  cancelledAt: string | null;
  /** A free trial: ends after a number of days, not months. */
  trial?: boolean;
}

/** The free trial on offer, when an admin has trials on and this professional can take one. */
interface TrialOffer {
  days: number;
  planName: string;
}
interface Pending {
  id: string;
  planName: string;
  months: number;
  modules: string[];
  status: 'PENDING' | 'AWAITING_PAYMENT';
  couponCode: string | null;
  offerName?: string | null;
  subtotal: number;
  discount: number;
  total: number;
}

interface AppliedCoupon {
  code: string;
  description: string | null;
  months: number;
  discount: number;
  total: number;
  /** False when a running offer takes at least as much off: the coupon isn't spent. */
  couponUsed: boolean;
  offerName: string | null;
}

// Terms a plan can be bought for (6 and 12 months were removed).
const MONTH_OPTIONS = [1, 3] as const;
type Term = (typeof MONTH_OPTIONS)[number];

// Admin-written bullets win; otherwise the built-in list.
const limitText = (n: number | null | undefined, unit: string, unlimited: string) =>
  n == null ? unlimited : `${n.toLocaleString('en-IN')} ${unit}`;

// Keep in sync with builtInFeatures() in app/admin/plans/page.tsx (its preview).
const planFeatures = (p: Plan) => Array.isArray(p.features) && p.features.length ? p.features : [
  p.toolQuota == null ? 'Every therapy tool, including new ones' : `Any ${p.toolQuota} therapy tools you choose`,
  limitText(p.maxClients, p.maxClients === 1 ? 'active client' : 'active clients', 'Unlimited clients'),
  limitText(p.maxSessionsPerMonth, 'sessions a month', 'Unlimited sessions'),
  limitText(p.maxAiReportsPerMonth, 'AI session reports a month', 'Unlimited AI session reports'),
  limitText(p.maxSttMinutesPerMonth, 'live-transcription minutes a month', 'Unlimited live transcription'),
  ...(p.ttsIncluded !== false ? ['Voice: spoken modules and read-aloud translation'] : []),
  'Session notes',
  'Progress tracking with PDF/CSV export',
  'Monthly or 3-month terms',
];

const inr = (n: number) => `₹${n.toLocaleString('en-IN')}`;

// Billing terms shown wherever someone is about to pay. Accurate to the
// backend: the order amount is priceMonthly × months, less any coupon
// (lib/billing/purchase.ts), and nothing renews or charges automatically.
function BillingNote({ style }: { style?: React.CSSProperties }) {
  return (
    <p className="lsub" style={style}>
      Paid once for the term you choose. Plans <b>never renew or charge you automatically</b>; we email
      you before your term ends. The total shown is everything you pay, with no extra fees. You can cancel
      any time from this page.{' '}
      <a href="/refunds" target="_blank" rel="noopener" style={{ color: 'inherit', textDecoration: 'underline' }}>
        Refund Policy
      </a>
    </p>
  );
}

export default function PlansPage() {
  useTherapistGuard();
  const { role, profile, setRoleAndProfile } = useAuthStore();
  const { sessions } = usePracticeData();

  const [plans, setPlans] = useState<Plan[]>([]);
  const [current, setCurrent] = useState<Current | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  // Paid plans are requested first and paid after an admin approves them.
  const [approvalRequired, setApprovalRequired] = useState(false);
  const [trialOffer, setTrialOffer] = useState<TrialOffer | null>(null);
  const [trialBusy, setTrialBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [term, setTerm] = useState<Term>(1);

  // request dialog
  const [reqPlan, setReqPlan] = useState<Plan | null>(null);
  const [months, setMonths] = useState<number>(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const [phone, setPhone] = useState('');
  // coupon: what's typed, and the server-priced result once applied
  const [couponInput, setCouponInput] = useState('');
  const [coupon, setCoupon] = useState<AppliedCoupon | null>(null);
  const [couponBusy, setCouponBusy] = useState(false);

  // pay for an approved request / withdraw a request
  const [payOpen, setPayOpen] = useState(false);
  const [payBusy, setPayBusy] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);

  // bumped after a top-up payment so the Top-ups card reloads
  const [topUpReload, setTopUpReload] = useState(0);

  // cancel plan
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);

  const load = useCallback(async () => {
    if (!profile?.id) return;
    setLoading(true);
    try {
      const [pRes, sRes] = await Promise.all([
        apiFetchCached('/api/plans'),
        apiFetchCached(`/api/subscriptions?therapistId=${profile.id}`),
      ]);
      if (pRes.ok) setPlans((await pRes.json()).plans || []);
      if (sRes.ok) {
        const d = await sRes.json();
        setCurrent(d.current);
        setPending(d.pendingRequest);
        setApprovalRequired(!!d.approvalRequired);
        setTrialOffer(d.trialOffer ?? null);
      }
      setLoadError(
        !pRes.ok ? await apiErrorMessage(pRes, 'load the plans') : !sRes.ok ? await apiErrorMessage(sRes, 'load your current plan') : ''
      );
    } catch (e) {
      setLoadError(caughtErrorMessage(e, 'load the plans'));
    }
    setLoading(false);
  }, [profile?.id]);

  useEffect(() => {
    if (role === 'THERAPIST') load();
  }, [role, load]);

  useErrorToast(loadError, load);

  // Tool access lives on the therapist profile in the auth store, so reload it
  // after a plan activates or the session-room gate would use the old tools.
  const refreshProfile = useCallback(async () => {
    const res = await apiFetch('/api/users/profile');
    if (res.ok) {
      const { user } = await res.json();
      if (user?.therapist) setRoleAndProfile(user.role, user.therapist);
    }
  }, [setRoleAndProfile]);

  const startTrial = async () => {
    setTrialBusy(true);
    try {
      const res = await apiFetch('/api/subscriptions/trial', { method: 'POST' });
      if (!res.ok) {
        await toastApiError(res, 'start your free trial');
      } else {
        const d = await res.json();
        toast(`Your free trial of ${d.planName} has started. It ends on ${fmtDate(d.endsAt)}.`, 'success');
        clearApiCache();
        await Promise.all([refreshProfile(), load()]);
      }
    } catch (e) {
      toast(caughtErrorMessage(e, 'start your free trial'), 'error');
    }
    setTrialBusy(false);
  };

  // Ask the backend (never the checkout popup) whether the order was paid.
  // The backend activates the plan as part of this check if the webhook
  // hasn't already.
  const confirmPayment = useCallback(
    async (orderId: string) => {
      const res = await apiFetch(`/api/payments/cashfree/order/${encodeURIComponent(orderId)}`);
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'check the payment status'));
      const data = await res.json().catch(() => ({}));
      if (data.orderStatus === 'PAID' && data.purpose === 'topup') {
        toast(data.topUpActivated ? 'Payment received — your top-up is ready to use.' : 'Payment received — starting your top-up…');
        clearApiCache();
        setTopUpReload((n) => n + 1);
        return true;
      }
      if (data.orderStatus === 'PAID') {
        toast(
          data.planActivated
            ? 'Payment received — your plan is active.'
            : 'Payment received — activating your plan…'
        );
        // The plan was activated server-side by a GET, which doesn't clear
        // cached reads — drop them so load() sees the new subscription.
        clearApiCache();
        await Promise.all([load(), refreshProfile()]);
        return true;
      }
      return false;
    },
    [load, refreshProfile]
  );

  // Back from a payment method that redirected away (?order_id=...).
  useEffect(() => {
    if (role !== 'THERAPIST') return;
    const orderId = new URLSearchParams(window.location.search).get('order_id');
    if (!orderId) return;
    window.history.replaceState(null, '', window.location.pathname);
    confirmPayment(orderId)
      .then((paid) => !paid && toast('Payment was not completed. You have not been charged.', 'warning'))
      .catch((e) => toast(caughtErrorMessage(e, 'check the payment status'), 'error'));
  }, [role, confirmPayment]);

  const openRequest = (p: Plan) => {
    setReqPlan(p);
    setMonths(term);
    setSelected(new Set(current?.moduleAccess?.slice(0, p.toolQuota ?? undefined) ?? []));
    setCouponInput('');
    setCoupon(null);
  };

  // Prices the order with the code; checkout checks it again server-side.
  const applyCoupon = async (term = months) => {
    if (!reqPlan || !couponInput.trim()) return;
    setCouponBusy(true);
    try {
      const res = await apiFetch('/api/coupons/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: couponInput, planId: reqPlan.id, months: term }),
      });
      if (!res.ok) {
        setCoupon(null);
        await toastApiError(res, 'apply that coupon');
      } else {
        const data = await res.json().catch(() => ({}));
        const couponUsed = data.couponUsed !== false;
        setCoupon({
          code: data.code, description: data.description, months: term, discount: data.discount, total: data.total,
          couponUsed, offerName: data.offerName ?? null,
        });
        // Not when re-pricing for a new term.
        if (term === months) {
          toast(couponUsed
            ? `Coupon ${data.code} applied.`
            : `The ${data.offerName ?? 'current'} offer already takes off as much or more, so your coupon isn't needed.`);
        }
      }
    } catch (e) {
      toast(caughtErrorMessage(e, 'apply that coupon'), 'error');
    } finally {
      setCouponBusy(false);
    }
  };

  // A coupon is priced for one term; re-price it when the term changes.
  const changeMonths = (m: number) => {
    setMonths(m);
    if (coupon) applyCoupon(m);
  };

  const toggleTool = (id: string) => {
    if (!reqPlan) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (reqPlan.toolQuota == null || next.size < reqPlan.toolQuota) next.add(id);
      return next;
    });
  };

  const submit = async () => {
    if (!reqPlan || !profile?.id) return;
    if (reqPlan.toolQuota != null && selected.size === 0) {
      toast('Please select at least one tool.', 'warning');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch('/api/subscriptions/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          therapistId: profile.id,
          planId: reqPlan.id,
          months,
          modules: Array.from(selected),
          couponCode: couponApplies ? coupon!.code : undefined,
        }),
      });
      if (!res.ok) {
        // e.g. the coupon expired or ran out since it was applied
        if (coupon) setCoupon(null);
        await toastApiError(res, 'request this plan');
      } else {
        toast(`Request for ${reqPlan.name} sent — an admin will review it.`);
        setReqPlan(null);
        load();
      }
    } catch (e) {
      toast(caughtErrorMessage(e, 'request this plan'), 'error');
    }
    setSubmitting(false);
  };

  const pay = async () => {
    if (!reqPlan) return;
    if (reqPlan.toolQuota != null && selected.size === 0) {
      toast('Please select at least one tool.', 'warning');
      return;
    }
    if (reqTotal > 0 && phone.replace(/\D/g, '').length < 10) {
      toast('Please enter a 10-digit phone number.', 'warning');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch('/api/payments/cashfree/subscription', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          planId: reqPlan.id,
          months,
          modules: Array.from(selected),
          customerPhone: phone,
          returnUrl: `${window.location.origin}/plans`,
          couponCode: coupon?.code,
        }),
      });
      if (!res.ok) {
        // e.g. the coupon expired or ran out since it was applied
        if (coupon) setCoupon(null);
        await toastApiError(res, 'start the payment');
        return;
      }
      const order = await res.json().catch(() => ({}));
      if (order.activated) {
        // ₹0 total: started without Cashfree.
        toast(`${reqPlan.name} is active.`);
        setReqPlan(null);
        clearApiCache();
        await Promise.all([load(), refreshProfile()]);
        return;
      }

      const result = await openCashfreeCheckout(order);
      if (result.redirected) return; // finishes on return via ?order_id=

      const paid = await confirmPayment(order.orderId);
      if (paid) setReqPlan(null);
      else toast(result.closedMessage ? 'Payment was cancelled. You have not been charged.' : 'Payment was not completed. Please try again.', 'warning');
    } catch (e) {
      toast(caughtErrorMessage(e, 'complete the payment'), 'error');
    } finally {
      setSubmitting(false);
    }
  };

  // Pay for a request an admin approved. Its price was fixed at approval.
  const payApproved = async () => {
    if (!pending) return;
    if (pending.total > 0 && phone.replace(/\D/g, '').length < 10) {
      toast('Please enter a 10-digit phone number.', 'warning');
      return;
    }
    setPayBusy(true);
    try {
      const res = await apiFetch('/api/payments/cashfree/subscription', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: pending.id, customerPhone: phone, returnUrl: `${window.location.origin}/plans` }),
      });
      if (!res.ok) {
        await toastApiError(res, 'start the payment');
        if (res.status === 409) load();
        return;
      }
      const order = await res.json().catch(() => ({}));
      if (order.activated) {
        toast(`${pending.planName} is active.`);
        setPayOpen(false);
        clearApiCache();
        await Promise.all([load(), refreshProfile()]);
        return;
      }
      const result = await openCashfreeCheckout(order);
      if (result.redirected) return; // finishes on return via ?order_id=
      const paid = await confirmPayment(order.orderId);
      if (paid) setPayOpen(false);
      else toast(result.closedMessage ? 'Payment was cancelled. You have not been charged.' : 'Payment was not completed. Please try again.', 'warning');
    } catch (e) {
      toast(caughtErrorMessage(e, 'complete the payment'), 'error');
    } finally {
      setPayBusy(false);
    }
  };

  const withdraw = async () => {
    if (!pending) return;
    setWithdrawing(true);
    try {
      const res = await apiFetch(`/api/subscriptions/request/${pending.id}`, { method: 'DELETE' });
      if (!res.ok) await toastApiError(res, 'withdraw the request');
      else toast('Your plan request was withdrawn.');
      setPayOpen(false);
      load();
    } catch (e) {
      toast(caughtErrorMessage(e, 'withdraw the request'), 'error');
    } finally {
      setWithdrawing(false);
    }
  };

  // Cancelling keeps the plan until its end date; `undo` restores it.
  const setCancelled = async (undo: boolean) => {
    setCancelBusy(true);
    try {
      const res = await apiFetch('/api/subscriptions/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ undo }),
      });
      if (!res.ok) {
        await toastApiError(res, undo ? 'undo the cancellation' : 'cancel your plan');
        return;
      }
      const data = await res.json().catch(() => ({}));
      setCurrent(data.current);
      setCancelOpen(false);
      toast(
        undo
          ? 'Cancellation undone — your plan continues.'
          : `Plan cancelled. You keep access until ${fmtDate(data.current.currentPeriodEnd)}.`
      );
    } catch (e) {
      toast(caughtErrorMessage(e, undo ? 'undo the cancellation' : 'cancel your plan'), 'error');
    } finally {
      setCancelBusy(false);
    }
  };

  const reqSubtotal = reqPlan ? reqPlan.priceMonthly * months : 0;
  const couponApplies = !!coupon && coupon.months === months;
  // The sale price for this term, unless a coupon takes more off. With a
  // coupon entered the server's price says which one won.
  const reqOffer = reqPlan?.offer?.[String(months)] ?? null;
  const reqTotal = couponApplies ? coupon!.total : reqOffer ? reqOffer.total : reqSubtotal;
  const offerWins = !!reqOffer && !(couponApplies && coupon!.couponUsed);
  const reqIsPaid = !!reqPlan && reqPlan.priceMonthly > 0;
  // Pay straight away only while admins don't approve plans first.
  const payNow = reqIsPaid && !approvalRequired;
  // "Manage Plan" opens this same dialog for the plan they're already on.
  const managing = !!reqPlan && current?.planName === reqPlan.name;

  const toolsAvailable = resolveAllowedModuleIds(profile).length;
  const currentPlan = current ? plans.find((p) => p.name === current.planName) ?? null : null;

  return (
    <StaadShell>
      <TopBar sessions={sessions} />

      <div className="phead">
        <div>
          <div className="eyebrow">Billing</div>
          <h1 className="phead__title">Plans</h1>
          <p className="phead__lead">What your practice is on, and what changes if you grow.</p>
        </div>
        <div className="phead__acts">
          <Chips<Term>
            value={term}
            onChange={setTerm}
            options={MONTH_OPTIONS.map((m) => ({ key: m, label: m === 1 ? 'Monthly' : `${m} months` }))}
          />
        </div>
      </div>

      {pending && (
        <div className="inline-err" style={{ background: 'var(--ok-soft)', color: 'var(--ok)', flexWrap: 'wrap', gap: 10 }} role="status">
          <span style={{ flex: 1, minWidth: 220 }}>
            {pending.status === 'AWAITING_PAYMENT' ? (
              <>
                Your request for <b>{pending.planName}</b> ({pending.months} month{pending.months === 1 ? '' : 's'}) was approved.
                Pay <b>{inr(pending.total)}</b>
                {pending.couponCode ? ` (coupon ${pending.couponCode} applied)` : pending.offerName ? ` (${pending.offerName} offer applied)` : ''} to start it.
              </>
            ) : (
              <>
                Your request for <b>{pending.planName}</b> ({pending.months} month{pending.months === 1 ? '' : 's'}
                {pending.total > 0 ? `, ${inr(pending.total)}` : ''}
                {pending.couponCode ? ` with coupon ${pending.couponCode}` : pending.offerName ? ` with the ${pending.offerName} offer` : ''}) is with an admin for approval.
                {pending.total > 0 ? ' You can pay once it is approved.' : ''}
              </>
            )}
          </span>
          {pending.status === 'AWAITING_PAYMENT' && (
            <Btn variant="primary" sm onClick={() => setPayOpen(true)}>
              Pay {inr(pending.total)}
            </Btn>
          )}
          <Btn variant="ghost" sm onClick={withdraw} disabled={withdrawing}>
            {withdrawing ? 'Withdrawing…' : 'Withdraw'}
          </Btn>
        </div>
      )}

      {/* Free trial: only when an admin has trials on and this professional
          hasn't used theirs and has no plan (the backend decides). */}
      {trialOffer && !current && (
        <div className="card card--flat" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 16, marginBottom: 16 }}>
          <div style={{ flex: 1, minWidth: 240 }}>
            <h2 className="sec__t">Try {trialOffer.planName} free for {trialOffer.days} days</h2>
            <p className="sec__s">
              Everything in {trialOffer.planName}, with every tool open. No payment needed, and nothing renews on its own: when it ends,
              choose a plan to keep going. One free trial per account.
            </p>
          </div>
          <Btn variant="primary" onClick={startTrial} disabled={trialBusy} icon={<IconArrowRightXs />}>
            {trialBusy ? 'Starting…' : 'Start free trial'}
          </Btn>
        </div>
      )}

      {/* What they're on now, and how much of it they've used. */}
      <div className={cx('bill-top', !current && 'bill-top--solo')}>
        <CurrentPlanHero
          current={current}
          loading={loading}
          toolsAvailable={toolsAvailable}
          toolsTotal={ALL_MODULE_IDS.length}
          busy={cancelBusy}
          onManage={currentPlan ? () => openRequest(currentPlan) : null}
          onCancel={() => setCancelOpen(true)}
          onUndo={() => setCancelled(true)}
        />
        {current && (
          <article className="card card--flat">
            <header style={{ marginBottom: 16 }}>
              <h2 className="sec__t">Usage this month</h2>
              <p className="sec__s">Reached a limit? Buy extra without changing your plan.</p>
            </header>
            <TopUpsCard reloadKey={topUpReload} />
          </article>
        )}
      </div>

      <Section
        title={current ? 'Change plan' : 'Choose a plan'}
        sub={`Prices are for the whole term${term === 1 ? '' : ` of ${term} months`}. Switch Monthly / 3 months at the top.`}
      >
        <div className="grid3">
          {loading ? (
            <>
              <SkeletonCard height={420} />
              <SkeletonCard height={420} />
              <SkeletonCard height={420} />
            </>
          ) : plans.length === 0 ? (
            <article className="card plan card--flat">
              <span className="plan__name">No plans available</span>
              <p className="mod__p">No subscription plans have been published yet. Check back soon.</p>
            </article>
          ) : (
            plans.map((p) => {
              const isCurrent = current?.planName === p.name;
              const listTotal = p.priceMonthly * term;
              const sale = p.offer?.[String(term)] ?? null;
              const total = sale ? sale.total : listTotal;
              return (
                <article key={p.id} className={cx('card plan', isCurrent ? 'card--lime' : 'card--flat', sale && !isCurrent && 'plan--sale')}>
                  {isCurrent && (
                    <Notch width={52}>
                      <button
                        type="button"
                        className="nbtn arrow"
                        aria-label="Open plan details"
                        onClick={() => openRequest(p)}
                      >
                        <IconArrowRightXs />
                      </button>
                    </Notch>
                  )}

                  <div>
                    {isCurrent && <span className="badge badge--solid">Current plan</span>}
                    {p.ownerTherapistId && (
                      <span className={cx('badge', isCurrent ? 'badge--onlime' : 'badge--lime')} style={{ marginLeft: isCurrent ? 6 : 0 }}>
                        Made for you
                      </span>
                    )}
                    <span className="plan__name" style={{ display: 'block' }}>
                      {p.name}
                    </span>
                    <p className="mod__p">{p.description || 'Everything your practice needs to run its day.'}</p>
                  </div>

                  {/* The large figure is what this term costs in total, so it
                      changes with the Monthly / 3 months chips. */}
                  <div>
                    {sale && (
                      <span className={cx('plan__offer', isCurrent && 'plan__offer--onlime')}>
                        <Tag size={13} strokeWidth={2.2} aria-hidden />
                        {sale.name}
                        {offerEnds(sale.endsAt) && <span className="plan__offer-ends">· {offerEnds(sale.endsAt)}</span>}
                      </span>
                    )}
                    <div className="plan__pricerow">
                      <span className="plan__price">{p.priceMonthly === 0 ? 'Free' : inr(total)}</span>
                      {sale && (
                        <s className="plan__was" aria-label={`was ${inr(listTotal)}`}>
                          {inr(listTotal)}
                        </s>
                      )}
                    </div>
                    {sale && sale.discount > 0 && (
                      <div className="plan__save">
                        You save {inr(sale.discount)}
                        {listTotal > 0 ? ` (${Math.round((sale.discount / listTotal) * 100)}% off)` : ''}
                      </div>
                    )}
                    <div className="plan__per">
                      {p.priceMonthly === 0
                        ? 'no charge'
                        : term === 1
                          ? 'for 1 month · paid once, no auto-renewal'
                          : `for ${term} months (${inr(Math.round(total / term))}/month) · paid once, no auto-renewal`}
                    </div>
                  </div>

                  <ul className="plan__list">
                    {planFeatures(p).map((f) => (
                      <li key={f}>
                        <span className="plan__tick">
                          <IconTick />
                        </span>
                        {f}
                      </li>
                    ))}
                  </ul>

                  <div className="plan__foot">
                    <Btn
                      variant={isCurrent ? 'onlime' : 'primary'}
                      onClick={() => openRequest(p)}
                      style={{ width: '100%', justifyContent: 'center' }}
                    >
                      {isCurrent ? 'Manage Plan' : p.priceMonthly > 0 && !approvalRequired ? `Get ${p.name}` : `Request ${p.name}`}
                    </Btn>
                  </div>
                </article>
              );
            })
          )}
        </div>
      </Section>

      <PlanContactAdmin />

      <div className="bill-trust">
        <TrustItem icon={<RefreshCcwDot size={16} />} title="Never renews on its own" text="You pay once for the term. We email you before it ends." />
        <TrustItem icon={<ShieldCheck size={16} />} title="Secure checkout" text="UPI, cards and netbanking through Cashfree. No extra fees." />
        <TrustItem icon={<CalendarX size={16} />} title="Cancel any time" text="Keep your plan to the end of the term; clients and notes are kept." />
      </div>

      <BillingNote style={{ margin: 0 }} />

      {/* cancel plan */}
      <DsDialog
        open={cancelOpen}
        onOpenChange={(o) => !o && setCancelOpen(false)}
        title={current ? `Cancel ${current.planName}?` : ''}
        description={
          current
            ? (
                <>
                  You keep your plan and tools until {fmtDate(current.currentPeriodEnd)}, then your account
                  moves to the free tier (your clients and notes are kept). Unused days aren&apos;t refunded,
                  except in the cases in our{' '}
                  <a href="/refunds" target="_blank" rel="noopener" style={{ color: 'inherit', textDecoration: 'underline' }}>
                    Refund Policy
                  </a>
                  . You can undo this any time before then.
                </>
              )
            : ''
        }
        footer={
          <>
            <button className="ds-btn ds-btn-ghost" onClick={() => setCancelOpen(false)}>
              Keep plan
            </button>
            <button className="ds-btn ds-btn-clay" onClick={() => setCancelled(false)} disabled={cancelBusy}>
              {cancelBusy ? 'Cancelling…' : 'Cancel plan'}
            </button>
          </>
        }
      />

      {/* plan request */}
      <DsDialog
        open={!!reqPlan}
        onOpenChange={(o) => !o && setReqPlan(null)}
        title={reqPlan ? `${managing ? 'Manage' : payNow ? 'Get' : 'Request'} ${reqPlan.name}` : ''}
        description={
          managing && current?.cancelledAt
            ? `Cancelled — you keep this plan until ${fmtDate(current.currentPeriodEnd)}. Undo below to keep it going.`
            : payNow
              ? 'Pay securely with Cashfree (UPI, cards, netbanking). Your plan starts as soon as payment is confirmed.'
              : reqIsPaid
                ? 'Send a request with any coupon. Once an admin approves it you can pay here (UPI, cards, netbanking); if the total is ₹0 it starts right away.'
                : 'An admin reviews every plan change before it takes effect.'
        }
        footer={
          <>
            {managing &&
              (current?.cancelledAt ? (
                <button
                  className="ds-btn ds-btn-outline sm:mr-auto"
                  onClick={() => setCancelled(true).then(() => setReqPlan(null))}
                  disabled={cancelBusy}
                >
                  {cancelBusy ? 'Saving…' : 'Undo cancellation'}
                </button>
              ) : (
                <button
                  className="ds-btn ds-btn-danger sm:mr-auto"
                  onClick={() => {
                    setReqPlan(null);
                    setCancelOpen(true);
                  }}
                >
                  Cancel plan
                </button>
              ))}
            <button className="ds-btn ds-btn-ghost" onClick={() => setReqPlan(null)}>
              {managing ? 'Close' : 'Cancel'}
            </button>
            {payNow ? (
              <button className="ds-btn ds-btn-clay" onClick={pay} disabled={submitting}>
                {submitting ? 'Processing…' : reqTotal === 0 ? 'Activate for free' : `Pay ${inr(reqTotal)}`}
              </button>
            ) : (
              <button className="ds-btn ds-btn-clay" onClick={submit} disabled={submitting}>
                {submitting ? 'Sending…' : 'Send request'}
              </button>
            )}
          </>
        }
      >
        {reqPlan && (
          <div className="space-y-4">
            <div>
              <div className="eyebrow" style={{ marginBottom: 8 }}>
                Term
              </div>
              <Chips<number>
                value={months}
                onChange={changeMonths}
                options={MONTH_OPTIONS.map((m) => ({ key: m, label: m === 1 ? '1 month' : `${m} months` }))}
              />
            </div>

            {reqPlan.toolQuota != null && (
              <div>
                <div className="eyebrow" style={{ marginBottom: 8 }}>
                  Choose up to {reqPlan.toolQuota} tools ({selected.size} selected)
                </div>
                <div style={{ maxHeight: 260, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
                  {MODULE_CATEGORIES.map((cat) => (
                    <div key={cat.id}>
                      <div className="lsub" style={{ marginBottom: 6 }}>
                        {cat.emoji} {cat.name}
                      </div>
                      <div className="chips">
                        {cat.modules.map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            className={cx('chip', selected.has(m.id) && 'on')}
                            aria-pressed={selected.has(m.id)}
                            onClick={() => toggleTool(m.id)}
                          >
                            {m.name}
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {reqIsPaid && (
              <div>
                {payNow && reqTotal > 0 && (
                  <>
                    <div className="eyebrow" style={{ marginBottom: 8 }}>
                      Phone number (for the payment receipt)
                    </div>
                    <input
                      className="ds-input"
                      type="tel"
                      inputMode="numeric"
                      autoComplete="tel-national"
                      placeholder="10-digit mobile number"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      style={{ width: '100%', marginBottom: 16 }}
                    />
                  </>
                )}

                <div className="eyebrow" style={{ marginBottom: 8 }}>
                  Coupon code
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="ds-input"
                    placeholder="Have a code?"
                    value={couponInput}
                    disabled={!!coupon || couponBusy}
                    onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                    onKeyDown={(e) => e.key === 'Enter' && applyCoupon()}
                    style={{ flex: 1, textTransform: 'uppercase' }}
                    aria-label="Coupon code"
                  />
                  {coupon ? (
                    <button
                      type="button"
                      className="ds-btn ds-btn-ghost"
                      onClick={() => {
                        setCoupon(null);
                        setCouponInput('');
                      }}
                    >
                      Remove
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ds-btn ds-btn-outline"
                      onClick={() => applyCoupon()}
                      disabled={couponBusy || !couponInput.trim()}
                    >
                      {couponBusy ? 'Checking…' : 'Apply'}
                    </button>
                  )}
                </div>
                {couponApplies && coupon!.couponUsed && (
                  <p className="lsub" style={{ marginTop: 8 }}>
                    <b>{coupon!.code}</b> applied{coupon!.description ? ` — ${coupon!.description}` : ''}: −{inr(coupon!.discount)}
                    {reqOffer ? ` (instead of the ${reqOffer.name} offer: offers and coupons don't combine)` : ''}
                  </p>
                )}
                {offerWins && (
                  <p className="lsub" style={{ marginTop: 8 }}>
                    <b>{reqOffer!.name}</b> offer: −{inr(couponApplies ? coupon!.discount : reqOffer!.discount)}
                    {offerEnds(reqOffer!.endsAt) ? ` · ${offerEnds(reqOffer!.endsAt)}` : ''}
                    {couponApplies && !coupon!.couponUsed ? `. It takes off as much or more than ${coupon!.code}, so the coupon isn't used.` : ''}
                  </p>
                )}

                <p className="lsub" style={{ marginTop: 8 }}>
                  Total:{' '}
                  {reqTotal < reqSubtotal && <s style={{ marginRight: 6 }}>{inr(reqSubtotal)}</s>}
                  <b>{inr(reqTotal)}</b> for {months} month{months === 1 ? '' : 's'}
                  {reqTotal === 0 && ' — nothing to pay'}
                  {!payNow && reqTotal > 0 && ' — you pay after approval'}
                </p>
                <BillingNote style={{ marginTop: 8 }} />
              </div>
            )}

          </div>
        )}
      </DsDialog>

      {/* pay for an approved request */}
      <DsDialog
        open={payOpen && !!pending}
        onOpenChange={(o) => !o && setPayOpen(false)}
        title={pending ? `Pay for ${pending.planName}` : ''}
        description="Pay securely with Cashfree (UPI, cards, netbanking). Your plan starts as soon as payment is confirmed."
        footer={
          <>
            <button className="ds-btn ds-btn-ghost" onClick={() => setPayOpen(false)}>
              Cancel
            </button>
            <button className="ds-btn ds-btn-clay" onClick={payApproved} disabled={payBusy}>
              {payBusy ? 'Processing…' : pending && pending.total > 0 ? `Pay ${inr(pending.total)}` : 'Activate'}
            </button>
          </>
        }
      >
        {pending && (
          <div className="space-y-4">
            <p className="lsub">
              {pending.months} month{pending.months === 1 ? '' : 's'} ·{' '}
              {pending.discount > 0 && <s style={{ marginRight: 6 }}>{inr(pending.subtotal)}</s>}
              <b>{inr(pending.total)}</b>
              {pending.couponCode ? ` with coupon ${pending.couponCode}` : pending.offerName ? ` with the ${pending.offerName} offer` : ''}
            </p>
            <BillingNote />
            {pending.total > 0 && (
              <div>
                <div className="eyebrow" style={{ marginBottom: 8 }}>
                  Phone number (for the payment receipt)
                </div>
                <input
                  className="ds-input"
                  type="tel"
                  inputMode="numeric"
                  autoComplete="tel-national"
                  placeholder="10-digit mobile number"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  style={{ width: '100%' }}
                />
              </div>
            )}
          </div>
        )}
      </DsDialog>
    </StaadShell>
  );
}

function TrustItem({ icon, title, text }: { icon: React.ReactNode; title: string; text: string }) {
  return (
    <div className="bill-trust__i">
      <span className="bill-trust__ic">{icon}</span>
      <span>
        <span className="bill-trust__t">{title}</span>
        <span className="bill-trust__s">{text}</span>
      </span>
    </div>
  );
}
