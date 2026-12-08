'use client';

// Plans page: "Build your own plan". The therapist picks how many sessions,
// clients, AI reports and transcription minutes they want a month and whether
// voice is included; the monthly price updates as they choose, from the
// per-item prices the admin set (Admin > Settings > Custom plans). The server
// prices it again (POST /api/plans/custom) and returns a plan of their own,
// which is then requested or bought like any other plan.
// Shows nothing while custom plans are switched off.
import React, { useEffect, useState } from 'react';
import { Btn } from '@/components/staad/parts';
import { apiFetch, apiFetchCached } from '@/lib/api';
import { caughtErrorMessage, toastApiError } from '@/lib/apiError';
import { toast } from '@/components/practice/ui';
import { bestOffer, offerEnds, type OfferView, type PlanOfferPrice } from '@/lib/offers';

interface Rates {
  base: number;
  session: number;
  client: number;
  aiReport: number;
  sttMinute: number;
  ttsMonthly: number;
}
interface Config {
  enabled: boolean;
  rates: Rates | null;
  max: { sessions: number; clients: number; aiReports: number; sttMinutes: number };
  /** Running sale offers on custom plans. */
  offers?: OfferView[];
}
export interface BuiltPlan {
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
  offer?: Record<string, PlanOfferPrice> | null;
}

type Counts = { sessions: string; clients: string; aiReports: string; sttMinutes: string };

const FIELDS: Array<{ key: keyof Counts; label: string; rate: keyof Rates; unit: string }> = [
  { key: 'sessions', label: 'Sessions a month', rate: 'session', unit: 'session' },
  { key: 'clients', label: 'Active clients', rate: 'client', unit: 'client' },
  { key: 'aiReports', label: 'AI session reports a month', rate: 'aiReport', unit: 'report' },
  { key: 'sttMinutes', label: 'Live-transcription minutes a month', rate: 'sttMinute', unit: 'minute' },
];

const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const count = (v: string) => (v.trim() === '' ? 0 : Number(v));

export function CustomPlanBuilder({ onBuilt, label }: { onBuilt: (plan: BuiltPlan) => void; label: string }) {
  const [config, setConfig] = useState<Config | null>(null);
  const [counts, setCounts] = useState<Counts>({ sessions: '20', clients: '10', aiReports: '0', sttMinutes: '0' });
  const [tts, setTts] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiFetchCached('/api/plans/custom')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setConfig(d))
      .catch(() => setConfig(null));
  }, []);

  if (!config?.enabled || !config.rates) return null;
  const rates = config.rates;

  const invalid = FIELDS.find(({ key }) => {
    const n = count(counts[key]);
    return !Number.isInteger(n) || n < 0 || n > config.max[key];
  });
  // Same sum the server makes (lib/billing/customPlan.ts), rounded up.
  const price = invalid
    ? null
    : Math.ceil(
        rates.base +
          FIELDS.reduce((sum, f) => sum + count(counts[f.key]) * rates[f.rate], 0) +
          (tts ? rates.ttsMonthly : 0)
      );
  const empty = count(counts.sessions) === 0 && count(counts.clients) === 0;
  // The running offer's monthly price (checkout re-prices for the term chosen).
  const sale = price != null && price > 0 ? bestOffer(config.offers ?? [], price) : null;

  const build = async () => {
    if (invalid || empty || price == null) return;
    setBusy(true);
    try {
      const res = await apiFetch('/api/plans/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessions: count(counts.sessions),
          clients: count(counts.clients),
          aiReports: count(counts.aiReports),
          sttMinutes: count(counts.sttMinutes),
          tts,
        }),
      });
      if (!res.ok) {
        await toastApiError(res, 'build your plan');
        return;
      }
      const { plan } = await res.json();
      onBuilt(plan);
    } catch (e) {
      toast(caughtErrorMessage(e, 'build your plan'), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="card card--flat" style={{ display: 'grid', gap: 16 }}>
      <div>
        <span className="plan__name" style={{ display: 'block' }}>Build your own plan</span>
        <p className="mod__p">
          Pick exactly what your practice needs. The price updates as you choose. Every therapy tool is included.
        </p>
      </div>

      <div className="fgrid">
        {FIELDS.map((f) => (
          <label key={f.key} style={{ display: 'grid', gap: 4 }}>
            <span className="lsub">
              {f.label}
              {rates[f.rate] > 0 && ` · ${inr(rates[f.rate])} per ${f.unit}`}
            </span>
            <input
              className="ds-input"
              type="number"
              min={0}
              max={config.max[f.key]}
              step={1}
              inputMode="numeric"
              value={counts[f.key]}
              onChange={(e) => setCounts((c) => ({ ...c, [f.key]: e.target.value }))}
            />
          </label>
        ))}
      </div>

      <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <input type="checkbox" checked={tts} onChange={(e) => setTts(e.target.checked)} />
        <span>
          Voice: spoken modules and read-aloud translation
          {rates.ttsMonthly > 0 && <span className="lsub"> · {inr(rates.ttsMonthly)} a month</span>}
        </span>
      </label>

      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div>
          {sale && (
            <span className="badge" style={{ display: 'inline-block', marginBottom: 6, background: 'var(--ds-clay-soft)', color: 'var(--ds-clay-ink)' }}>
              {sale.offer.name}
              {offerEnds(sale.offer.endsAt) ? ` · ${offerEnds(sale.offer.endsAt)}` : ''}
            </span>
          )}
          {sale && price != null && (
            <s className="lsub" style={{ display: 'block' }}>
              {inr(price)}
            </s>
          )}
          <span className="plan__price">{price == null ? '—' : inr(sale ? price - sale.discount : price)}</span>
          <div className="plan__per">
            {invalid
              ? `${invalid.label}: enter a whole number from 0 to ${config.max[invalid.key].toLocaleString('en-IN')}.`
              : empty
                ? 'Choose at least one session or client.'
                : `a month${rates.base > 0 ? `, including a ${inr(rates.base)} base fee` : ''} · paid once per term, no auto-renewal`}
          </div>
        </div>
        <Btn variant="primary" onClick={build} disabled={busy || !!invalid || empty || price == null || price < 1}>
          {busy ? 'Working…' : label}
        </Btn>
      </div>
    </article>
  );
}
