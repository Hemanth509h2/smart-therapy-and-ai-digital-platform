'use client';

// Plans page: "Build your own plan". The therapist picks how many sessions,
// clients, AI reports and transcription minutes they want a month and whether
// voice is included; the monthly price updates as they choose, from the
// per-item prices the admin set (Admin > Settings > Custom plans). The server
// prices it again (POST /api/plans/custom) and returns a plan of their own,
// which is then requested or bought like any other plan.
// Shows nothing while custom plans are switched off.
import React, { useCallback, useEffect, useState } from 'react';
import { Tag } from 'lucide-react';
import { Btn, Section } from '@/components/staad/parts';
import { apiFetch, apiFetchCached } from '@/lib/api';
import { apiErrorMessage, caughtErrorMessage, toastApiError } from '@/lib/apiError';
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

// `step`: what the − / + buttons and the slider move by.
const FIELDS: Array<{ key: keyof Counts; label: string; short: string; rate: keyof Rates; unit: string; step: number }> = [
  { key: 'sessions', label: 'Sessions a month', short: 'sessions', rate: 'session', unit: 'session', step: 1 },
  { key: 'clients', label: 'Active clients', short: 'clients', rate: 'client', unit: 'client', step: 1 },
  { key: 'aiReports', label: 'AI session reports a month', short: 'AI reports', rate: 'aiReport', unit: 'report', step: 1 },
  { key: 'sttMinutes', label: 'Live-transcription minutes a month', short: 'transcription minutes', rate: 'sttMinute', unit: 'minute', step: 10 },
];

const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const count = (v: string) => (v.trim() === '' ? 0 : Number(v));

export function CustomPlanBuilder({ onBuilt, label }: { onBuilt: (plan: BuiltPlan) => void; label: string }) {
  const [config, setConfig] = useState<Config | null>(null);
  // Set when the config couldn't be loaded, so a server problem shows instead
  // of looking the same as "switched off".
  const [loadError, setLoadError] = useState('');
  const [counts, setCounts] = useState<Counts>({ sessions: '20', clients: '10', aiReports: '0', sttMinutes: '0' });
  const [tts, setTts] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setLoadError('');
    apiFetchCached('/api/plans/custom')
      .then(async (r) => {
        if (!r.ok) throw new Error(await apiErrorMessage(r, 'load custom plans'));
        return r.json();
      })
      .then((d) => setConfig(d))
      .catch((e) => {
        setConfig(null);
        setLoadError(caughtErrorMessage(e, 'load custom plans'));
      });
  }, []);

  useEffect(load, [load]);

  if (loadError) {
    return (
      <Section title="Build your own plan">
        <article className="card card--flat" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
          <p className="mod__p" style={{ flex: 1, minWidth: 220, margin: 0 }}>{loadError}</p>
          <Btn variant="ghost" sm onClick={load} style={{ padding: '0 20px' }}>Try again</Btn>
        </article>
      </Section>
    );
  }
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
  const total = price == null ? null : sale ? price - sale.discount : price;

  const setCount = (key: keyof Counts, n: number) =>
    setCounts((c) => ({ ...c, [key]: String(Math.min(config.max[key], Math.max(0, Math.round(n)))) }));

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

  // Lines of the price summary: only what costs something.
  const lines = [
    ...(rates.base > 0 ? [{ label: 'Base fee', amount: rates.base }] : []),
    ...FIELDS.filter((f) => rates[f.rate] > 0 && count(counts[f.key]) > 0).map((f) => ({
      label: `${count(counts[f.key]).toLocaleString('en-IN')} × ${f.short}`,
      amount: count(counts[f.key]) * rates[f.rate],
    })),
    ...(tts && rates.ttsMonthly > 0 ? [{ label: 'Voice', amount: rates.ttsMonthly }] : []),
  ];

  return (
    <Section title="Build your own plan" sub="Pick exactly what your practice needs. Every therapy tool is included.">
      <div className="bill-build">
        <div className="bill-items">
          {FIELDS.map((f) => {
            const max = config.max[f.key];
            const n = count(counts[f.key]);
            const ok = Number.isInteger(n) && n >= 0 && n <= max;
            return (
              <div key={f.key} className="bill-item">
                <div style={{ minWidth: 0 }}>
                  <span className="bill-item__t" style={{ display: 'block' }} id={`cpb-${f.key}`}>{f.label}</span>
                  <span className="bill-item__s">
                    {rates[f.rate] > 0 ? `${inr(rates[f.rate])} per ${f.unit} a month` : 'Included'}
                    {!ok && ` · enter 0 to ${max.toLocaleString('en-IN')}`}
                  </span>
                </div>
                <div className="bill-step">
                  <button type="button" aria-label={`Fewer ${f.short}`} disabled={!ok || n <= 0} onClick={() => setCount(f.key, n - f.step)}>−</button>
                  <input
                    type="number"
                    min={0}
                    max={max}
                    step={1}
                    inputMode="numeric"
                    aria-labelledby={`cpb-${f.key}`}
                    value={counts[f.key]}
                    onChange={(e) => setCounts((c) => ({ ...c, [f.key]: e.target.value }))}
                  />
                  <button type="button" aria-label={`More ${f.short}`} disabled={!ok || n >= max} onClick={() => setCount(f.key, n + f.step)}>+</button>
                </div>
                <input
                  type="range"
                  min={0}
                  max={max}
                  step={f.step}
                  value={ok ? n : 0}
                  aria-labelledby={`cpb-${f.key}`}
                  onChange={(e) => setCount(f.key, Number(e.target.value))}
                />
              </div>
            );
          })}

          <label className="bill-item bill-item--toggle">
            <div style={{ minWidth: 0 }}>
              <span className="bill-item__t" style={{ display: 'block' }}>Voice</span>
              <span className="bill-item__s">
                Spoken modules and read-aloud translation{rates.ttsMonthly > 0 ? ` · ${inr(rates.ttsMonthly)} a month` : ''}
              </span>
            </div>
            <input type="checkbox" checked={tts} onChange={(e) => setTts(e.target.checked)} />
            <span className={`bill-switch${tts ? ' bill-switch--on' : ''}`} aria-hidden />
          </label>
        </div>

        <aside className="bill-sum" aria-live="polite">
          <div className="eyebrow">Your plan, per month</div>
          {lines.length > 0 && (
            <ul className="bill-sum__lines">
              {lines.map((l) => (
                <li key={l.label}>
                  <span>{l.label}</span>
                  <span>{inr(l.amount)}</span>
                </li>
              ))}
            </ul>
          )}
          <div>
            {sale && (
              <span className="plan__offer">
                <Tag size={13} strokeWidth={2.2} aria-hidden />
                {sale.offer.name}
                {offerEnds(sale.offer.endsAt) && <span className="plan__offer-ends">· {offerEnds(sale.offer.endsAt)}</span>}
              </span>
            )}
            <div className="plan__pricerow">
              <span className="plan__price">{total == null ? '—' : inr(total)}</span>
              {sale && price != null && <s className="plan__was">{inr(price)}</s>}
            </div>
            {sale && <div className="plan__save">You save {inr(sale.discount)} a month</div>}
            <div className="plan__per" style={{ marginTop: 6 }}>
              a month · paid once per term, no auto-renewal
            </div>
          </div>
          {(invalid || empty) && (
            <div className="bill-sum__err">
              {invalid
                ? `${invalid.label}: enter a whole number from 0 to ${config.max[invalid.key].toLocaleString('en-IN')}.`
                : 'Choose at least one session or client.'}
            </div>
          )}
          <button
            type="button"
            className="bill-btn bill-btn--lime"
            style={{ width: '100%', height: 48 }}
            onClick={build}
            disabled={busy || !!invalid || empty || price == null || price < 1}
          >
            {busy ? 'Working…' : label}
          </button>
        </aside>
      </div>
    </Section>
  );
}
