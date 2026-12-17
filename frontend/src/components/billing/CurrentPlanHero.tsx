'use client';

// Plans page: the plan the therapist is on now (or the free tier), how much of
// the term is left, and what they can do with it. Display only; the page owns
// every action (manage, cancel, undo).
import React from 'react';
import { fmtDate } from '@/lib/practice';
import { SkeletonCard } from '@/components/staad/parts';

export interface HeroPlan {
  planName: string;
  status: string;
  months: number;
  startedAt: string;
  currentPeriodEnd: string;
  renewalCount: number;
  cancelledAt: string | null;
  toolQuota: number | null;
  /** A free trial: every tool open, ends after a number of days. */
  trial?: boolean;
}

const DAY = 86_400_000;

const titleCase = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, ' ');

export function CurrentPlanHero({
  current,
  loading,
  toolsAvailable,
  toolsTotal,
  busy,
  onManage,
  onCancel,
  onUndo,
}: {
  current: HeroPlan | null;
  loading: boolean;
  toolsAvailable: number;
  toolsTotal: number;
  busy: boolean;
  /** Opens the plan dialog; null when the plan isn't in the list any more. */
  onManage: (() => void) | null;
  onCancel: () => void;
  onUndo: () => void;
}) {
  if (loading) return <SkeletonCard height={300} />;

  if (!current) {
    return (
      <aside className="panel bill-hero">
        <div>
          <div className="eyebrow">Your plan</div>
          <h2 className="bill-hero__name">Free tier</h2>
          <p className="panel__s" style={{ margin: '6px 0 0' }}>
            Browse everything, then choose a plan below to add clients, run sessions and use the therapy tools. Paid
            plans start as soon as payment is confirmed.
          </p>
        </div>
        <div className="bill-facts">
          <Fact k="Therapy tools" v={`${toolsAvailable} of ${toolsTotal}`} />
          <Fact k="Billing" v="Nothing to pay" />
          <Fact k="Renewal" v="Never automatic" />
        </div>
        <span className="panel__glow" />
      </aside>
    );
  }

  const start = new Date(current.startedAt).getTime();
  const end = new Date(current.currentPeriodEnd).getTime();
  const now = Date.now();
  const daysLeft = Math.max(0, Math.ceil((end - now) / DAY));
  const usedPct = end > start ? Math.min(100, Math.max(0, ((now - start) / (end - start)) * 100)) : 100;
  const cancelled = !!current.cancelledAt;

  return (
    <aside className="panel bill-hero">
      <div className="bill-hero__head">
        <div>
          <div className="eyebrow">Your plan</div>
          <h2 className="bill-hero__name">{current.planName}</h2>
        </div>
        <span className={`bill-pill${cancelled ? ' bill-pill--warn' : ''}`}>
          <span className="bill-pill__dot" />
          {cancelled ? 'Cancelled' : titleCase(current.status)}
        </span>
      </div>

      <div className="bill-term">
        <div className="bill-term__row">
          <span>
            {fmtDate(current.startedAt)} → {fmtDate(current.currentPeriodEnd)}
          </span>
          <b>
            {daysLeft} day{daysLeft === 1 ? '' : 's'} left
          </b>
        </div>
        <div className="bar" role="progressbar" aria-label="Term used" aria-valuenow={Math.round(usedPct)} aria-valuemin={0} aria-valuemax={100}>
          <div className="bar__fill" style={{ width: `${usedPct}%` }} />
        </div>
        {cancelled && (
          <span className="bill-term__row" style={{ color: '#ffb26b' }}>
            You keep {current.planName} until {fmtDate(current.currentPeriodEnd)}, then move to the free tier.
          </span>
        )}
      </div>

      <div className="bill-facts">
        <Fact
          k="Term"
          v={current.trial
            ? `Free trial, ${Math.max(1, Math.round((new Date(current.currentPeriodEnd).getTime() - new Date(current.startedAt).getTime()) / DAY))} days`
            : `${current.months} month${current.months === 1 ? '' : 's'}`}
        />
        <Fact k="Therapy tools" v={current.trial || current.toolQuota == null ? `All ${toolsTotal}` : `${toolsAvailable} of ${toolsTotal}`} />
        <Fact k="Renewals" v={current.renewalCount > 0 ? `${current.renewalCount}×` : 'First term'} />
      </div>

      <div className="bill-acts">
        {onManage && (
          <button type="button" className="bill-btn bill-btn--lime" onClick={onManage}>
            Manage plan
          </button>
        )}
        {cancelled ? (
          <button type="button" className="bill-btn bill-btn--line" onClick={onUndo} disabled={busy}>
            {busy ? 'Saving…' : 'Undo cancellation'}
          </button>
        ) : (
          <button type="button" className="bill-btn bill-btn--line" onClick={onCancel}>
            Cancel plan
          </button>
        )}
      </div>
      <span className="panel__glow" />
    </aside>
  );
}

function Fact({ k, v }: { k: string; v: string }) {
  return (
    <div className="bill-fact">
      <span className="bill-fact__k">{k}</span>
      <span className="bill-fact__v">{v}</span>
    </div>
  );
}
