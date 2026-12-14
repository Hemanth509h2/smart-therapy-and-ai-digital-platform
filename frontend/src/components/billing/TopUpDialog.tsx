'use client';

// Buy a top-up (extra sessions, clients, AI reports or transcription minutes,
// as a pack or a custom amount at the admin's per-item price) from wherever the
// therapist hit a plan limit. TopUpHost, mounted once in the root layout,
// opens TopUpDialog when apiFetch announces a 402 PLAN_LIMIT_REACHED with
// canTopUp (PLAN_LIMIT_EVENT); the Plans page opens it from its Top-ups card.
//
// Paying: the backend creates the Cashfree order; the top-up starts only
// once the backend sees the order PAID (never trust the checkout popup).
// Methods that redirect away come back to /plans?order_id=…, which the Plans
// page confirms.
import React, { useCallback, useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { DsDialog, toast } from '@/components/practice/ui';
import { useAuthStore } from '@/store/useAuthStore';
import { apiFetch, clearApiCache, PLAN_LIMIT_EVENT, PLAN_REQUIRED_EVENT } from '@/lib/api';
import { apiErrorMessage, caughtErrorMessage, toastApiError } from '@/lib/apiError';
import { openCashfreeCheckout } from '@/lib/cashfree';
import { fmtDate } from '@/lib/practice';
import {
  customTopUpPrice, fetchTopUps, KIND_EXPIRY_NOTE, KIND_OF_LIMIT, KIND_TITLE, KIND_UNIT, lastDay, TOP_UP_KINDS,
  type LimitName, type TopUpKind, type TopUpRow, type TopUpState,
} from '@/lib/topUps';
import { offerEnds, topUpOfferPrice } from '@/lib/offers';

const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const KINDS: TopUpKind[] = TOP_UP_KINDS;

/** Asks the backend whether a top-up order was paid; true once it has started. */
export async function confirmTopUpPayment(orderId: string): Promise<boolean> {
  const res = await apiFetch(`/api/payments/cashfree/order/${encodeURIComponent(orderId)}`);
  if (!res.ok) throw new Error(await apiErrorMessage(res, 'check the payment status'));
  const data = await res.json().catch(() => ({}));
  if (data.orderStatus !== 'PAID') return false;
  // Started server-side by a GET, which doesn't clear cached reads.
  clearApiCache();
  toast(data.topUpActivated ? 'Payment received — your top-up is ready to use.' : 'Payment received — starting your top-up…');
  return true;
}

export function TopUpDialog({
  open,
  onOpenChange,
  kind: focusKind,
  reason,
  onChanged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Show only this kind's packs (the limit that was hit); all kinds when unset. */
  kind?: TopUpKind | null;
  /** Why the dialog opened, e.g. the server's limit message. */
  reason?: string | null;
  /** Called after a purchase, request or withdrawal. */
  onChanged?: () => void;
}) {
  const [state, setState] = useState<TopUpState | null>(null);
  const [loadError, setLoadError] = useState('');
  const [packId, setPackId] = useState<string | null>(null);
  // A custom amount of this kind is selected instead of a pack.
  const [customKind, setCustomKind] = useState<TopUpKind | null>(null);
  const [customAmount, setCustomAmount] = useState('10');
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const s = await fetchTopUps();
      setState(s);
      return s;
    } catch (e) {
      setLoadError(caughtErrorMessage(e, 'load the top-ups'));
      return null;
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setPackId(null);
    setCustomKind(null);
    load().then((s) => {
      if (!s) return;
      const first = s.packs.find((p) => (!focusKind || p.kind === focusKind) && s.kinds[p.kind]?.available);
      setPackId(first?.id ?? null);
      // No pack for it, but a custom amount is offered: start there.
      if (!first) {
        const k = (focusKind ? [focusKind] : KINDS).find((kk) => s.kinds[kk]?.custom);
        if (k) setCustomKind(k);
      }
    });
  }, [open, focusKind, load]);

  const kinds = focusKind ? [focusKind] : KINDS;
  const packs = state?.packs.filter((p) => kinds.includes(p.kind) && state.kinds[p.kind]?.available) ?? [];
  const customKinds = state ? kinds.filter((k) => state.kinds[k]?.custom) : [];
  const rateOf = (k: TopUpKind) => state?.customRates?.[k] ?? 0;
  const maxOf = (k: TopUpKind) => state?.customMax?.[k] ?? 0;
  const amountNum = Number(customAmount);
  const customValid = !!customKind && Number.isInteger(amountNum) && amountNum >= 1 && amountNum <= maxOf(customKind);
  // A custom amount at the admin's rate, less the best running offer (as the server prices it).
  const customPrice = (k: TopUpKind, n: number) => topUpOfferPrice(state?.offers ?? [], k, customTopUpPrice(rateOf(k), n));
  const pack = customKind ? null : packs.find((p) => p.id === packId) ?? null;
  // What would be bought: a pack, or a custom amount priced like the backend does.
  const item = pack
    ? { kind: pack.kind, price: pack.price, body: { packId: pack.id } as Record<string, unknown> }
    : customKind && customValid
      ? { kind: customKind, price: customPrice(customKind, amountNum).price, body: { kind: customKind, amount: amountNum } as Record<string, unknown> }
      : null;
  const awaiting = state?.requests.filter((r) => kinds.includes(r.kind)) ?? [];
  const approval = !!state?.approvalRequired;
  const blocked = state ? kinds.map((k) => state.kinds[k]).find((k) => k && !k.available && k.reason)?.reason : null;

  const changed = () => {
    onChanged?.();
    load();
  };

  // Checkout for a pack (pay now) or an approved request (topUpId).
  const checkout = async (body: Record<string, unknown>) => {
    if (phone.replace(/\D/g, '').length < 10) {
      toast('Please enter a 10-digit phone number.', 'warning');
      return;
    }
    setBusy(true);
    try {
      const res = await apiFetch('/api/payments/cashfree/top-up', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, customerPhone: phone, returnUrl: `${window.location.origin}/plans` }),
      });
      if (!res.ok) {
        await toastApiError(res, 'start the payment');
        if (res.status === 409 || res.status === 404) load();
        return;
      }
      const order = await res.json().catch(() => ({}));
      const result = await openCashfreeCheckout(order);
      if (result.redirected) return; // finishes on /plans?order_id=
      if (await confirmTopUpPayment(order.orderId)) {
        onChanged?.();
        onOpenChange(false);
      } else {
        toast(result.closedMessage ? 'Payment was cancelled. You have not been charged.' : 'Payment was not completed. Please try again.', 'warning');
      }
    } catch (e) {
      toast(caughtErrorMessage(e, 'complete the payment'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const request = async () => {
    if (!item) return;
    setBusy(true);
    try {
      const res = await apiFetch('/api/top-ups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item.body),
      });
      if (!res.ok) await toastApiError(res, 'send the request');
      else toast("Request sent. We'll email you once an admin approves it; then you can pay.");
      changed();
    } catch (e) {
      toast(caughtErrorMessage(e, 'send the request'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async (r: TopUpRow) => {
    setBusy(true);
    try {
      const res = await apiFetch(`/api/top-ups/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
      if (!res.ok) await toastApiError(res, 'withdraw the request');
      else toast('Request withdrawn.');
      changed();
    } catch (e) {
      toast(caughtErrorMessage(e, 'withdraw the request'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const payable = awaiting.find((r) => r.status === 'AWAITING_PAYMENT');
  const pendingSameKind = item ? awaiting.some((r) => r.kind === item.kind) : false;
  const needsPhone = (!approval && !!item) || !!payable;
  const expiresAt = item ? state?.kinds[item.kind]?.expiresAt : null;

  return (
    <DsDialog
      open={open}
      onOpenChange={onOpenChange}
      title={focusKind ? `Buy ${KIND_TITLE[focusKind].toLowerCase()}` : 'Buy a top-up'}
      description={
        reason ||
        (approval
          ? 'Top-ups add to your plan’s limits. An admin approves each request, then you pay here.'
          : 'Top-ups add to your plan’s limits. Pay securely with Cashfree (UPI, cards, netbanking); it starts as soon as payment is confirmed.')
      }
      footer={
        <>
          <button className="ds-btn ds-btn-ghost" onClick={() => onOpenChange(false)}>
            Close
          </button>
          {payable ? (
            <button className="ds-btn ds-btn-clay" disabled={busy} onClick={() => checkout({ topUpId: payable.id })}>
              {busy ? 'Processing…' : `Pay ${inr(payable.price)}`}
            </button>
          ) : (
            item && (
              <button
                className="ds-btn ds-btn-clay"
                disabled={busy || (approval && pendingSameKind)}
                onClick={() => (approval ? request() : checkout(item.body))}
              >
                {busy ? 'Processing…' : approval ? 'Request approval' : `Pay ${inr(item.price)}`}
              </button>
            )
          )}
        </>
      }
    >
      {!state && !loadError && <p className="lsub">Loading…</p>}
      {loadError && (
        <p className="lsub" style={{ color: 'var(--ds-red)' }}>
          {loadError}{' '}
          <button className="ds-btn ds-btn-ghost ds-btn-sm" onClick={load}>
            Try again
          </button>
        </p>
      )}

      {state && (
        <div className="space-y-4">
          {awaiting.length > 0 && (
            <div className="space-y-2">
              <div className="eyebrow">Your requests</div>
              {awaiting.map((r) => (
                <div
                  key={r.id}
                  className="flex items-center gap-3 rounded-xl px-3 py-2 text-[13.5px]"
                  style={{ border: '1px solid var(--ds-border)' }}
                >
                  <span className="min-w-0 flex-1">
                    <b>{r.label}</b> ·{' '}
                    {r.listPrice != null && r.listPrice > r.price && <s style={{ marginRight: 4 }}>{inr(r.listPrice)}</s>}
                    {inr(r.price)}
                    {r.offerName ? ` (${r.offerName})` : ''}
                    <br />
                    <span style={{ color: 'var(--ds-muted)' }}>
                      {r.status === 'PENDING' ? 'Waiting for an admin to approve' : 'Approved — pay below to start it'}
                    </span>
                  </span>
                  <button className="ds-btn ds-btn-ghost ds-btn-sm" disabled={busy} onClick={() => withdraw(r)}>
                    Withdraw
                  </button>
                </div>
              ))}
            </div>
          )}

          {!payable && packs.length > 0 && (
            <div className="space-y-2" role="radiogroup" aria-label="Top-up">
              <div className="eyebrow">Choose a top-up</div>
              {packs.map((p) => {
                const on = !customKind && p.id === packId;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => {
                      setPackId(p.id);
                      setCustomKind(null);
                    }}
                    className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-[14px] transition-colors"
                    style={{
                      border: `1.5px solid ${on ? 'var(--ds-clay)' : 'var(--ds-border)'}`,
                      background: on ? 'var(--ds-clay-soft)' : 'transparent',
                    }}
                  >
                    <span className="min-w-0 flex-1">
                      <b>{p.name || p.label}</b>
                      {p.name && <span style={{ color: 'var(--ds-muted)' }}> · {p.label}</span>}
                      {!focusKind && (
                        <span className="block text-[12px]" style={{ color: 'var(--ds-muted)' }}>
                          {KIND_TITLE[p.kind]}
                        </span>
                      )}
                      {p.offerName && (
                        <span className="block text-[12px]" style={{ color: 'var(--ds-clay-ink)' }}>
                          {p.offerName}
                          {offerEnds(p.offerEndsAt) ? ` · ${offerEnds(p.offerEndsAt)}` : ''}
                        </span>
                      )}
                    </span>
                    {p.listPrice != null && p.listPrice > p.price && (
                      <s style={{ color: 'var(--ds-muted)' }}>{inr(p.listPrice)}</s>
                    )}
                    <b>{inr(p.price)}</b>
                  </button>
                );
              })}
            </div>
          )}

          {!payable && customKinds.length > 0 && (
            <div className="space-y-2">
              <div className="eyebrow">Or choose your own amount</div>
              {customKinds.map((k) => {
                const on = customKind === k;
                return (
                  <div
                    key={k}
                    className="rounded-xl px-3 py-2.5 text-[14px]"
                    style={{
                      border: `1.5px solid ${on ? 'var(--ds-clay)' : 'var(--ds-border)'}`,
                      background: on ? 'var(--ds-clay-soft)' : 'transparent',
                    }}
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => setCustomKind(k)}
                      className="flex w-full items-center gap-3 text-left"
                    >
                      <span className="min-w-0 flex-1">
                        <b>{KIND_TITLE[k]}</b>
                        <span style={{ color: 'var(--ds-muted)' }}> · {inr(rateOf(k))} per {KIND_UNIT[k][0]}</span>
                      </span>
                      {on && customValid && (() => {
                        const list = customTopUpPrice(rateOf(k), amountNum);
                        const sale = customPrice(k, amountNum);
                        return (
                          <span className="text-right">
                            {sale.offer && <s style={{ color: 'var(--ds-muted)', marginRight: 6 }}>{inr(list)}</s>}
                            <b>{inr(sale.price)}</b>
                            {sale.offer && (
                              <span className="block text-[12px]" style={{ color: 'var(--ds-clay-ink)' }}>{sale.offer.name}</span>
                            )}
                          </span>
                        );
                      })()}
                    </button>
                    {on && (
                      <label className="mt-2 flex items-center gap-2">
                        <span style={{ color: 'var(--ds-muted)' }}>How many {KIND_UNIT[k][1]}?</span>
                        <input
                          className="ds-input"
                          type="number"
                          min={1}
                          max={maxOf(k)}
                          step={1}
                          inputMode="numeric"
                          value={customAmount}
                          onChange={(e) => setCustomAmount(e.target.value)}
                          style={{ width: 120 }}
                        />
                      </label>
                    )}
                    {on && !customValid && (
                      <span className="mt-1 block text-[12px]" style={{ color: 'var(--ds-red)' }}>
                        Enter a whole number from 1 to {maxOf(k).toLocaleString('en-IN')}.
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {item && !payable && (
            <p className="lsub">
              {KIND_EXPIRY_NOTE[item.kind]}
              {expiresAt && <> Bought now, it can be used until <b>{fmtDate(lastDay(expiresAt))}</b>.</>} One-time
              purchase; it never renews.
            </p>
          )}

          {!payable && packs.length === 0 && customKinds.length === 0 && (
            <p className="lsub">
              {blocked || 'No top-ups are on sale for this right now.'} You can also upgrade on the{' '}
              <a href="/plans" style={{ textDecoration: 'underline' }}>
                Plans page
              </a>
              .
            </p>
          )}

          {needsPhone && (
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
  );
}

/**
 * Opens TopUpDialog when a therapist hits a limit they can top up, and a
 * "Choose a plan" pop-up when they try something that needs a plan and have
 * none (402 PLAN_REQUIRED, or promptForPlan() before e.g. Add Client). Not in
 * the session room, where a pop-up would get in the way of the call.
 */
export function TopUpHost() {
  const role = useAuthStore((s) => s.role);
  const pathname = usePathname();
  const router = useRouter();
  const [hit, setHit] = useState<{ kind: TopUpKind; message: string } | null>(null);
  const [noPlan, setNoPlan] = useState<string | null>(null);
  const inSession = pathname?.startsWith('/session/') ?? false;

  useEffect(() => {
    if (role !== 'THERAPIST' || inSession || pathname === '/plans') return;
    const onNoPlan = (e: Event) => {
      const msg = (e as CustomEvent<string>).detail;
      setNoPlan(typeof msg === 'string' && msg ? msg : 'You need an active plan for this.');
    };
    window.addEventListener(PLAN_REQUIRED_EVENT, onNoPlan);
    return () => window.removeEventListener(PLAN_REQUIRED_EVENT, onNoPlan);
  }, [role, inSession, pathname]);

  useEffect(() => {
    if (role !== 'THERAPIST') return;
    const onLimit = (e: Event) => {
      const d = (e as CustomEvent<{ limit?: LimitName; message?: string }>).detail;
      const kind = d?.limit ? KIND_OF_LIMIT[d.limit] : undefined;
      if (kind) setHit({ kind, message: d.message || '' });
    };
    window.addEventListener(PLAN_LIMIT_EVENT, onLimit);
    return () => window.removeEventListener(PLAN_LIMIT_EVENT, onLimit);
  }, [role]);

  return (
    <>
      <TopUpDialog
        open={!!hit}
        onOpenChange={(o) => !o && setHit(null)}
        kind={hit?.kind}
        reason={hit?.message}
      />
      <DsDialog
        open={!!noPlan}
        onOpenChange={(o) => !o && setNoPlan(null)}
        title="Choose a plan to continue"
        description={noPlan ?? ''}
        footer={
          <>
            <button className="ds-btn ds-btn-ghost" onClick={() => setNoPlan(null)}>
              Not now
            </button>
            <button
              className="ds-btn ds-btn-clay"
              onClick={() => {
                setNoPlan(null);
                router.push('/plans');
              }}
            >
              See plans
            </button>
          </>
        }
      >
        <p className="lsub" style={{ margin: 0 }}>
          A plan lets you add clients, book and run sessions, and save notes and reports. Plans are paid once for
          the term you choose and never renew automatically.
        </p>
      </DsDialog>
    </>
  );
}
