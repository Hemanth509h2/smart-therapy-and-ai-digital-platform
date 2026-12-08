'use client';

// Plans page card: this month's usage against the plan's limits (including
// active top-ups), the top-ups in use, and a button to buy more.
import React, { useCallback, useEffect, useState } from 'react';
import { Btn, SkeletonCard } from '@/components/staad/parts';
import { TopUpDialog } from '@/components/billing/TopUpDialog';
import { fmtDate } from '@/lib/practice';
import { caughtErrorMessage } from '@/lib/apiError';
import { fetchTopUps, lastDay, type LimitName, type TopUpState } from '@/lib/topUps';

const ROWS: Array<{ key: LimitName; label: string; per: string }> = [
  { key: 'sessions', label: 'Sessions', per: 'this month' },
  { key: 'clients', label: 'Clients', per: 'in total' },
  { key: 'aiReports', label: 'AI session reports', per: 'this month' },
  { key: 'sttMinutes', label: 'Transcription minutes', per: 'this month' },
];

export function TopUpsCard({ reloadKey }: { reloadKey?: unknown }) {
  const [state, setState] = useState<TopUpState | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      setState(await fetchTopUps());
      setError('');
    } catch (e) {
      setError(caughtErrorMessage(e, 'load your usage'));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load, reloadKey]);

  if (error) return <p className="mod__p">{error}</p>;
  if (!state) return <SkeletonCard height={220} />;
  if (!state.limits) return <p className="mod__p">Top-ups add to a plan&apos;s limits. Choose a plan first.</p>;

  const canBuy = Object.values(state.kinds).some((k) => k.available) || state.requests.length > 0;
  const awaitingPay = state.requests.some((r) => r.status === 'AWAITING_PAYMENT');

  return (
    <div className="bill-usage">
      <div className="bill-meters">
        {ROWS.map(({ key, label, per }) => {
          const max = state.limits![key];
          const used = state.usage[key];
          const full = max != null && used >= max;
          // Unlimited: a faint full bar, so the row still reads as a meter.
          const pct = max == null ? 100 : max === 0 ? 100 : Math.min(100, (used / max) * 100);
          return (
            <div key={key} className={full ? 'bill-meter--full' : max == null ? 'bill-meter--inf' : undefined}>
              <div className="bill-meter__row">
                <span className="bill-meter__label">
                  {label} <span className="lsub">{per}</span>
                </span>
                <span className="bill-meter__val">
                  <b>{used.toLocaleString('en-IN')}</b>
                  {max == null ? ' · unlimited' : ` of ${max.toLocaleString('en-IN')}`}
                </span>
              </div>
              <div className="bar" role="progressbar" aria-label={`${label} ${per}`} aria-valuenow={used} aria-valuemin={0} aria-valuemax={max ?? undefined}>
                <div className="bar__fill" style={{ width: `${pct}%` }} />
              </div>
            </div>
          );
        })}
      </div>

      {state.active.length > 0 && (
        <div>
          <div className="eyebrow" style={{ marginBottom: 8 }}>
            Top-ups in use
          </div>
          <div className="bill-chiplist">
            {state.active.map((t) => (
              <span key={t.id} className="bill-chip">
                {t.label}
                {t.expiresAt && <span className="lsub">until {fmtDate(lastDay(t.expiresAt))}</span>}
              </span>
            ))}
          </div>
        </div>
      )}

      {state.requests.length > 0 && (
        <p className="lsub" style={{ margin: 0 }}>
          {awaitingPay
            ? 'A top-up request was approved and is waiting for payment.'
            : 'A top-up request is waiting for an admin to approve it.'}
        </p>
      )}

      {canBuy ? (
        <div>
          <Btn variant="primary" sm onClick={() => setOpen(true)} style={{ padding: "0 20px" }}>
            {awaitingPay ? 'Pay for top-up' : 'Buy extra'}
          </Btn>
        </div>
      ) : (
        <p className="lsub" style={{ margin: 0 }}>
          No top-ups are available for your plan right now. Need more? Upgrade below.
        </p>
      )}

      <TopUpDialog open={open} onOpenChange={setOpen} onChanged={load} />
    </div>
  );
}
