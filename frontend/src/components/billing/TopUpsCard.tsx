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
  if (!state) return <SkeletonCard height={120} />;
  if (!state.limits) return <p className="mod__p">Top-ups add to a plan&apos;s limits. Choose a plan above first.</p>;

  const canBuy = Object.values(state.kinds).some((k) => k.available) || state.requests.length > 0;

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <div className="fgrid">
        {ROWS.map(({ key, label, per }) => {
          const max = state.limits![key];
          const used = state.usage[key];
          const full = max != null && used >= max;
          return (
            <div key={key}>
              <div className="lsub" style={{ marginBottom: 2 }}>
                {label} {per}
              </div>
              <b style={full ? { color: 'var(--ds-red)' } : undefined}>
                {max == null ? `${used.toLocaleString('en-IN')} · unlimited` : `${used.toLocaleString('en-IN')} of ${max.toLocaleString('en-IN')}`}
              </b>
            </div>
          );
        })}
      </div>

      {state.active.length > 0 && (
        <div>
          <div className="eyebrow" style={{ marginBottom: 6 }}>
            Top-ups in use
          </div>
          <ul className="lsub" style={{ margin: 0, paddingLeft: 18 }}>
            {state.active.map((t) => (
              <li key={t.id}>
                {t.label}
                {t.expiresAt && <> · until {fmtDate(lastDay(t.expiresAt))}</>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {state.requests.length > 0 && (
        <p className="lsub" style={{ margin: 0 }}>
          {state.requests.some((r) => r.status === 'AWAITING_PAYMENT')
            ? 'A top-up request was approved and is waiting for payment.'
            : 'A top-up request is waiting for an admin to approve it.'}
        </p>
      )}

      {canBuy ? (
        <div>
          <Btn variant="primary" sm onClick={() => setOpen(true)}>
            {state.requests.some((r) => r.status === 'AWAITING_PAYMENT') ? 'Pay for top-up' : 'Buy extra'}
          </Btn>
        </div>
      ) : (
        <p className="lsub" style={{ margin: 0 }}>
          No top-ups are available for your plan right now. Need more? Upgrade above.
        </p>
      )}

      <TopUpDialog open={open} onOpenChange={setOpen} onChanged={load} />
    </div>
  );
}
