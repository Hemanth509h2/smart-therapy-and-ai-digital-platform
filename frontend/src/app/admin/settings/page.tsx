'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Calculator,
  CheckCircle2,
  CircleDashed,
  Clock,
  CreditCard,
  LifeBuoy,
  Lock,
  Plug,
  PlusCircle,
  Puzzle,
  Save,
  Search,
  Server,
  SlidersHorizontal,
  ToggleRight,
  type LucideIcon,
} from 'lucide-react';
import { AdminPage, Badge, Btn, CARD, cx, EmptyState, ErrorBanner, Input, Spinner, useAdminQuery } from '@/components/admin/kit';
import { toast } from '@/components/practice/ui';
import { adminFetch, fmtDateTime } from '@/lib/adminApi';
import { caughtErrorMessage } from '@/lib/apiError';

type Value = string | number | boolean;
interface SettingRow {
  key: string;
  value: Value;
  default: Value;
  isDefault: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  /** False when this admin's role can't change it (see backend settingPermission). */
  editable?: boolean;
}
interface Integrations {
  cashfree: { configured: boolean; mode: string | null };
  smtp: { configured: boolean };
  livekit: { configured: boolean };
  transcription: { configured: boolean };
  cron: { configured: boolean };
}

// Labels and grouping for each setting key (keys come from backend lib/settings.ts).
const GROUPS: { title: string; description: string; fields: { key: string; label: string; hint?: string; unit?: string }[] }[] = [
  {
    title: 'Features',
    description: 'Turn platform features on or off for everyone.',
    fields: [
      { key: 'features.aiInsights', label: 'AI insights during sessions' },
      { key: 'features.transcription', label: 'Live transcription', hint: 'When off, new transcription connections are refused.' },
    ],
  },
  {
    title: 'Billing',
    description: 'How professionals get a paid plan and top-ups.',
    fields: [
      {
        key: 'billing.approvalBeforePayment',
        label: 'Admin approves plans before payment',
        hint: 'On: professionals request a plan (with any coupon), you approve it on Subscriptions, then they pay. Off: they pay straight away. A ₹0 total never goes to Cashfree.',
      },
      {
        key: 'billing.topUpApprovalBeforePayment',
        label: 'Admin approves top-ups before payment',
        hint: 'Top-ups are extra sessions, clients, AI reports or transcription minutes a professional buys at a plan limit (packs are set on Plans). On: you approve each request on Subscriptions, then they pay. Off: they pay straight away.',
      },
    ],
  },
  {
    title: 'Custom plans',
    description: 'Professionals can build their own plan on the Plans page. Set a price for each item: their monthly price is worked out from these automatically (base fee + each item × its price), and checked again when they buy.',
    fields: [
      { key: 'billing.customPlan.enabled', label: 'Let professionals build their own plan', hint: 'Set the prices below first. Custom plans include every therapy tool.' },
      { key: 'billing.customPlan.baseMonthlyInr', label: 'Base fee per month', unit: '₹' },
      { key: 'billing.customPlan.sessionInr', label: 'Per session a month', unit: '₹' },
      { key: 'billing.customPlan.clientInr', label: 'Per client', unit: '₹' },
      { key: 'billing.customPlan.aiReportInr', label: 'Per AI session report a month', unit: '₹' },
      { key: 'billing.customPlan.sttMinuteInr', label: 'Per live-transcription minute a month', unit: '₹' },
      { key: 'billing.customPlan.ttsMonthlyInr', label: 'Voice (text-to-speech) per month', unit: '₹' },
    ],
  },
  {
    title: 'Custom top-ups',
    description: 'Let professionals type their own top-up amount at a price per item. 0 = not offered for that item (the packs on Plans still are).',
    fields: [
      { key: 'billing.customTopUp.sessionInr', label: 'Per extra session', unit: '₹' },
      { key: 'billing.customTopUp.clientInr', label: 'Per extra client', unit: '₹' },
      { key: 'billing.customTopUp.aiReportInr', label: 'Per extra AI session report', unit: '₹' },
      { key: 'billing.customTopUp.sttMinuteInr', label: 'Per extra transcription minute', unit: '₹' },
    ],
  },
  {
    title: 'Data retention',
    description: 'How long session data is kept.',
    fields: [{ key: 'retention.transcriptHours', label: 'Delete live transcripts after', unit: 'hours', hint: 'The cleanup job runs once a day, so data may live up to a day longer.' }],
  },
  {
    title: 'Support contact',
    description: 'Shown to professionals and clients who need help.',
    fields: [{ key: 'support.email', label: 'Support email' }],
  },
  {
    title: 'Usage cost estimates',
    description: 'Used by the Usage page to estimate spend. These do not change billing.',
    fields: [
      { key: 'costs.aiAnalysisInr', label: 'Cost per AI analysis', unit: '₹' },
      { key: 'costs.transcriptionMinuteInr', label: 'Cost per transcription minute', unit: '₹' },
      { key: 'costs.aiReportInr', label: 'Cost per AI session report', unit: '₹' },
      { key: 'costs.videoMinuteInr', label: 'Cost per video session minute', unit: '₹', hint: 'For the whole call, all participants together.' },
      { key: 'usage.alertMonthlyAnalyses', label: 'Flag professionals above', unit: 'AI analyses / month' },
    ],
  },
  {
    title: 'Hosting & database',
    description: 'Fixed monthly bills and plan limits, shown on the Usage page.',
    fields: [
      { key: 'costs.hostingMonthlyInr', label: 'Server hosting per month', unit: '₹' },
      { key: 'costs.databaseMonthlyInr', label: 'Databases per month', unit: '₹', hint: 'Both Neon databases together.' },
      { key: 'limits.appDbMb', label: 'App database storage limit', unit: 'MB' },
      { key: 'limits.hipaaDbMb', label: 'HIPAA database storage limit', unit: 'MB' },
    ],
  },
];

// Section menu icons, by group title.
const GROUP_ICONS: Record<string, LucideIcon> = {
  Features: ToggleRight,
  Billing: CreditCard,
  'Custom plans': Puzzle,
  'Custom top-ups': PlusCircle,
  'Data retention': Clock,
  'Support contact': LifeBuoy,
  'Usage cost estimates': Calculator,
  'Hosting & database': Server,
};
const slug = (t: string) => `set-${t.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

export default function AdminSettingsPage() {
  const { data, loading, error, reload } = useAdminQuery<{ settings: SettingRow[]; integrations: Integrations }>('/api/admin/settings', 'load the settings');
  const [form, setForm] = useState<Record<string, Value>>({});
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState('');
  // Keys the admin has edited since the last save. A background refresh of
  // the data (shared admin cache) reseeds only the others, so typing is
  // never overwritten.
  const touched = useRef(new Set<string>());

  const byKey = useMemo(() => new Map((data?.settings ?? []).map((s) => [s.key, s])), [data]);
  useEffect(() => {
    if (!data) return;
    setForm((prev) => {
      const next = { ...prev };
      for (const s of data.settings) if (!touched.current.has(s.key)) next[s.key] = s.value;
      return next;
    });
  }, [data]);

  const setField = (key: string, v: Value) => {
    touched.current.add(key);
    setForm((x) => ({ ...x, [key]: v }));
  };

  const dirty = (data?.settings ?? []).filter((s) => String(form[s.key]) !== String(s.value));
  const dirtyKeys = new Set(dirty.map((s) => s.key));

  const discard = () => {
    touched.current.clear();
    if (data) setForm(Object.fromEntries(data.settings.map((s) => [s.key, s.value])));
  };

  const save = async () => {
    const body: Record<string, Value> = {};
    for (const s of dirty) {
      const v = form[s.key];
      if (typeof s.default === 'number') {
        const n = Number(v);
        if (v === '' || !Number.isFinite(n) || n < 0) {
          toast(`Enter a number of 0 or more for “${labelOf(s.key)}”.`, 'error');
          return;
        }
        body[s.key] = n;
      } else body[s.key] = v;
    }
    setSaving(true);
    try {
      await adminFetch('/api/admin/settings', { method: 'PATCH', json: body, action: 'save the settings' });
      toast('Settings saved.');
      touched.current.clear();
      reload();
    } catch (e) {
      toast(caughtErrorMessage(e, 'save the settings'), 'error');
    } finally {
      setSaving(false);
    }
  };

  // Search: settings whose label, hint or group match.
  const q = query.trim().toLowerCase();
  const groups = GROUPS.map((g) => ({
    ...g,
    fields: g.fields.filter((f) => byKey.has(f.key) && (!q || `${g.title} ${f.label} ${f.hint ?? ''}`.toLowerCase().includes(q))),
  })).filter((g) => g.fields.length > 0);
  const showIntegrations = !q || 'integrations payments cashfree email smtp video livekit transcription cron'.includes(q);

  const saveLabel = dirty.length ? `Save ${dirty.length} change${dirty.length === 1 ? '' : 's'}` : 'Saved';

  return (
    <AdminPage
      title="Settings"
      description="Feature switches, billing, custom plans, data retention, support contact and cost estimates."
      permission="settings"
      actions={
        <Btn icon={<Save className="h-4 w-4" />} onClick={save} loading={saving} disabled={!dirty.length}>
          {saveLabel}
        </Btn>
      }
    >
      {error && <ErrorBanner message={error} onRetry={reload} />}
      {loading && !data ? (
        <div className="flex justify-center py-20"><Spinner /></div>
      ) : data ? (
        <div className="grid items-start gap-6 lg:grid-cols-[230px_minmax(0,1fr)]">
          {/* Section menu */}
          <nav aria-label="Settings sections" className="space-y-3 lg:sticky lg:top-4">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2" style={{ color: 'var(--ink-muted)' }} />
              <Input aria-label="Search settings" placeholder="Search settings" value={query} onChange={(e) => setQuery(e.target.value)} style={{ paddingLeft: 34 }} />
            </div>
            <ul className={cx(CARD, 'hidden space-y-0.5 p-2 lg:block')}>
              {GROUPS.map((g) => {
                const Icon = GROUP_ICONS[g.title] ?? SlidersHorizontal;
                const changed = g.fields.filter((f) => dirtyKeys.has(f.key)).length;
                const hidden = !groups.some((x) => x.title === g.title);
                return (
                  <li key={g.title}>
                    <a
                      href={`#${slug(g.title)}`}
                      className={cx('flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-semibold transition-colors hover:bg-[var(--sage-light)]', hidden && 'opacity-40')}
                      style={{ color: 'var(--ink)' }}
                    >
                      <Icon className="h-4 w-4 shrink-0" style={{ color: 'var(--ink-muted)' }} />
                      <span className="flex-1 truncate">{g.title}</span>
                      {changed > 0 && (
                        <span className="rounded-full px-1.5 text-[11px] font-bold" style={{ background: 'var(--sage)', color: 'var(--on-sage)' }} title={`${changed} unsaved`}>
                          {changed}
                        </span>
                      )}
                    </a>
                  </li>
                );
              })}
              <li>
                <a href="#set-integrations" className="flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-semibold transition-colors hover:bg-[var(--sage-light)]" style={{ color: 'var(--ink)' }}>
                  <Plug className="h-4 w-4 shrink-0" style={{ color: 'var(--ink-muted)' }} />
                  <span className="flex-1">Integrations</span>
                </a>
              </li>
            </ul>
          </nav>

          <div className="min-w-0 space-y-6 pb-24">
            {groups.length === 0 && !showIntegrations && <EmptyState icon={<Search className="h-5 w-5" />} title="No settings match" body={`Nothing matches “${query}”.`} />}

            {groups.map((g) => {
              const Icon = GROUP_ICONS[g.title] ?? SlidersHorizontal;
              return (
                <section key={g.title} id={slug(g.title)} className={cx(CARD, 'scroll-mt-4 overflow-hidden')}>
                  <header className="flex items-start gap-3 border-b px-5 py-4" style={{ borderColor: 'var(--glass-border)' }}>
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full" style={{ background: 'var(--sage-light)', color: 'var(--ink)' }}>
                      <Icon className="h-4 w-4" />
                    </span>
                    <div className="min-w-0">
                      <h2 className="font-heading text-lg" style={{ color: 'var(--ink)' }}>{g.title}</h2>
                      <p className="text-xs font-medium" style={{ color: 'var(--ink-muted)' }}>{g.description}</p>
                    </div>
                  </header>
                  <div className="divide-y" style={{ borderColor: 'var(--glass-border)' }}>
                    {g.fields.map((f) => (
                      <SettingField key={f.key} f={f} s={byKey.get(f.key)!} value={form[f.key]} changed={dirtyKeys.has(f.key)} onChange={(v) => setField(f.key, v)} />
                    ))}
                  </div>
                  {g.title === 'Custom plans' && !q && <CustomPlanPreview form={form} />}
                </section>
              );
            })}

            {showIntegrations && (
              <section id="set-integrations" className={cx(CARD, 'scroll-mt-4 overflow-hidden')}>
                <header className="flex items-start gap-3 border-b px-5 py-4" style={{ borderColor: 'var(--glass-border)' }}>
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full" style={{ background: 'var(--sage-light)', color: 'var(--ink)' }}>
                    <Plug className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <h2 className="font-heading text-lg" style={{ color: 'var(--ink)' }}>Integrations</h2>
                    <p className="text-xs font-medium" style={{ color: 'var(--ink-muted)' }}>
                      Read-only. Configured in the server environment; secrets are never shown here. See System health for live checks.
                    </p>
                  </div>
                </header>
                <div className="grid gap-3 p-5 sm:grid-cols-2 xl:grid-cols-3">
                  <IntegrationTile label="Payments (Cashfree)" ok={data.integrations.cashfree.configured} extra={data.integrations.cashfree.mode ? `${data.integrations.cashfree.mode} mode` : undefined} />
                  <IntegrationTile label="Email (SMTP)" ok={data.integrations.smtp.configured} />
                  <IntegrationTile label="Video (LiveKit)" ok={data.integrations.livekit.configured} />
                  <IntegrationTile label="Transcription relay token" ok={data.integrations.transcription.configured} />
                  <IntegrationTile label="Cron secret" ok={data.integrations.cron.configured} />
                </div>
              </section>
            )}
          </div>

          {/* Save bar: follows the page while there are unsaved changes. */}
          {dirty.length > 0 && (
            <div className="fixed inset-x-0 bottom-4 z-40 flex justify-center px-4" role="region" aria-label="Unsaved changes">
              <div className="flex flex-wrap items-center gap-3 rounded-full py-2 pl-5 pr-2 shadow-xl" style={{ background: 'var(--ink)', color: 'var(--glass-bg)' }}>
                <span className="text-sm font-semibold">
                  {dirty.length} unsaved change{dirty.length === 1 ? '' : 's'}
                </span>
                <button type="button" onClick={discard} className="rounded-full px-3 py-1.5 text-sm font-semibold opacity-80 hover:opacity-100">
                  Discard
                </button>
                <button
                  type="button"
                  onClick={save}
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
                  style={{ background: 'var(--glass-bg)', color: 'var(--ink)' }}
                >
                  <Save className="h-4 w-4" /> {saving ? 'Saving…' : saveLabel}
                </button>
              </div>
            </div>
          )}
        </div>
      ) : !loading ? (
        <EmptyState title="Nothing to show" />
      ) : null}
    </AdminPage>
  );
}

type FieldDef = (typeof GROUPS)[number]['fields'][number];

/** One setting: label, help and history on the left; its control on the right. */
function SettingField({ f, s, value, changed, onChange }: { f: FieldDef; s: SettingRow; value: Value | undefined; changed: boolean; onChange: (v: Value) => void }) {
  const locked = s.editable === false;
  const isBool = typeof s.default === 'boolean';
  const isNum = typeof s.default === 'number';
  const atDefault = String(value) === String(s.default);
  const meta = s.updatedAt ? `Last changed ${fmtDateTime(s.updatedAt)}${s.updatedBy ? ` by ${s.updatedBy}` : ''}` : 'Using the default';

  return (
    <div className="relative grid gap-3 px-5 py-4 md:grid-cols-[minmax(0,1fr)_240px] md:items-center">
      {changed && <span aria-hidden className="absolute inset-y-3 left-0 w-1 rounded-r-full" style={{ background: 'var(--sage)' }} />}
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span id={`lbl-${f.key}`} className="text-sm font-semibold" style={{ color: 'var(--ink)' }}>{f.label}</span>
          {changed && <Badge tone="info">Unsaved</Badge>}
          {locked && (
            <Badge tone="neutral" title="Your admin role can't change this">
              <Lock className="h-3 w-3" /> Locked
            </Badge>
          )}
        </div>
        {f.hint && <p className="text-xs leading-relaxed" style={{ color: 'var(--ink-muted)' }}>{f.hint}</p>}
        <p className="text-[11px]" style={{ color: 'var(--ink-muted)', opacity: 0.85 }}>
          {meta}
          {!isBool && ` · Default ${isNum && f.unit === '₹' ? `₹${s.default}` : String(s.default) || '—'}`}
          {!locked && !atDefault && (
            <>
              {' · '}
              <button type="button" className="font-semibold underline underline-offset-2" style={{ color: 'var(--ink)' }} onClick={() => onChange(s.default)}>
                Reset to default
              </button>
            </>
          )}
        </p>
      </div>

      <div className="md:justify-self-end md:w-full">
        {isBool ? (
          <div className="flex items-center gap-2 md:justify-end">
            <span className="text-xs font-semibold" style={{ color: 'var(--ink-muted)' }}>{value ? 'On' : 'Off'}</span>
            <Switch checked={!!value} disabled={locked} labelledBy={`lbl-${f.key}`} onChange={onChange} />
          </div>
        ) : (
          <div className="relative">
            {f.unit === '₹' && (
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm font-semibold" style={{ color: 'var(--ink-muted)' }}>₹</span>
            )}
            <Input
              aria-labelledby={`lbl-${f.key}`}
              type={isNum ? 'number' : f.key === 'support.email' ? 'email' : 'text'}
              min={isNum ? 0 : undefined}
              step="any"
              inputMode={isNum ? 'decimal' : undefined}
              value={String(value ?? '')}
              disabled={locked}
              onChange={(e) => onChange(e.target.value)}
              style={{
                paddingLeft: f.unit === '₹' ? 26 : undefined,
                paddingRight: f.unit && f.unit !== '₹' ? Math.min(160, 18 + f.unit.length * 7) : undefined,
                opacity: locked ? 0.6 : undefined,
              }}
            />
            {f.unit && f.unit !== '₹' && (
              <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs font-semibold" style={{ color: 'var(--ink-muted)' }}>{f.unit}</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Switch({ checked, disabled, labelledBy, onChange }: { checked: boolean; disabled?: boolean; labelledBy: string; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="relative h-6 w-11 shrink-0 rounded-full transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
      style={{ background: checked ? 'var(--sage)' : 'var(--glass-border)', outlineColor: 'var(--ink)', border: checked ? undefined : '1px solid var(--field-border, var(--glass-border))' }}
    >
      <span
        className="absolute top-1/2 h-[18px] w-[18px] -translate-y-1/2 rounded-full shadow transition-all"
        style={{ left: checked ? 'calc(100% - 21px)' : 3, background: checked ? 'var(--on-sage)' : '#fff' }}
      />
    </button>
  );
}

/** Custom plans: what a sample plan costs with the prices as typed (saved or not). */
function CustomPlanPreview({ form }: { form: Record<string, Value> }) {
  const n = (k: string) => {
    const v = Number(form[`billing.customPlan.${k}`]);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const sample = { sessions: 20, clients: 10, aiReports: 10 };
  const price = Math.ceil(n('baseMonthlyInr') + sample.sessions * n('sessionInr') + sample.clients * n('clientInr') + sample.aiReports * n('aiReportInr'));
  const enabled = form['billing.customPlan.enabled'] === true;
  const priced = ['baseMonthlyInr', 'sessionInr', 'clientInr', 'aiReportInr', 'sttMinuteInr', 'ttsMonthlyInr'].some((k) => n(k) > 0);

  return (
    <div className="space-y-2 border-t px-5 py-4" style={{ borderColor: 'var(--glass-border)', background: 'var(--sage-light)' }}>
      <div className="text-[11px] font-bold uppercase tracking-wider" style={{ color: 'var(--ink-muted)' }}>Example</div>
      <p className="text-sm" style={{ color: 'var(--ink)' }}>
        {sample.sessions} sessions, {sample.clients} clients and {sample.aiReports} AI reports a month would cost{' '}
        <b className="font-heading text-base">₹{price.toLocaleString('en-IN')}</b> a month
        {n('baseMonthlyInr') > 0 ? `, including the ₹${n('baseMonthlyInr').toLocaleString('en-IN')} base fee` : ''}.
      </p>
      {!enabled ? (
        <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>Off: professionals don&apos;t see the plan builder on their Plans page.</p>
      ) : !priced || price < 1 ? (
        <p className="flex items-start gap-1.5 text-xs font-semibold" style={{ color: '#b45309' }}>
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          Custom plans are on but the prices add up to ₹0, so professionals see the builder and can&apos;t buy. Set the prices above.
        </p>
      ) : (
        <p className="flex items-start gap-1.5 text-xs font-semibold" style={{ color: '#15803d' }}>
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          On: professionals can build and buy their own plan on the Plans page.
        </p>
      )}
    </div>
  );
}

function IntegrationTile({ label, ok, extra }: { label: string; ok: boolean; extra?: string }) {
  return (
    <div className="flex items-center gap-3 rounded-2xl border px-4 py-3" style={{ borderColor: 'var(--glass-border)' }}>
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full" style={{ background: ok ? 'rgba(22,163,74,0.12)' : 'var(--sage-light)', color: ok ? '#15803d' : 'var(--ink-muted)' }}>
        {ok ? <CheckCircle2 className="h-4 w-4" /> : <CircleDashed className="h-4 w-4" />}
      </span>
      <div className="min-w-0">
        <div className="truncate text-sm font-semibold" style={{ color: 'var(--ink)' }}>{label}</div>
        <Configured ok={ok} extra={extra} />
      </div>
    </div>
  );
}

function Configured({ ok, extra }: { ok: boolean; extra?: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Badge tone={ok ? 'good' : 'neutral'}>{ok ? 'Configured' : 'Not configured'}</Badge>
      {extra && <Badge tone={extra.startsWith('production') ? 'info' : 'warn'}>{extra}</Badge>}
    </span>
  );
}

function labelOf(key: string) {
  for (const g of GROUPS) for (const f of g.fields) if (f.key === key) return f.label;
  return key;
}
