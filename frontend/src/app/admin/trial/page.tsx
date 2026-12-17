'use client';

// Admin > Coupons & offers > Free trial: whether professionals can start a free
// trial from Plans, how long it lasts and which paid plan it gives
// (GET/PUT /api/admin/trial; backend-express/src/lib/billing/trial.ts).
// An admin can also start one for a professional from their page, on or off.

import { useEffect, useState } from 'react';
import { Gift, Timer, Users } from 'lucide-react';
import { AdminPage, Btn, Card, ErrorBanner, Field, Input, Section, Select, Spinner, StatCard, useAdmin, useAdminQuery } from '@/components/admin/kit';
import { OnOffButton } from '@/components/ui/on-off-button';
import { adminFetch, inr, num } from '@/lib/adminApi';
import { caughtErrorMessage } from '@/lib/apiError';
import { toast } from '@/components/practice/ui';

interface TrialData {
  enabled: boolean;
  days: number;
  planId: string;
  plans: { id: string; name: string; priceMonthly: number; isActive: boolean }[];
  stats: { started: number; active: number };
}

export default function AdminTrialPage() {
  const { can } = useAdmin();
  const { data, loading, error, reload } = useAdminQuery<TrialData>('/api/admin/trial', 'load the free trial settings');
  const [enabled, setEnabled] = useState(false);
  const [days, setDays] = useState('14');
  const [planId, setPlanId] = useState('');
  const [saving, setSaving] = useState(false);
  const editable = can('billing.write');

  useEffect(() => {
    if (!data) return;
    setEnabled(data.enabled);
    setDays(String(data.days));
    setPlanId(data.planId);
  }, [data]);

  const daysNum = Number(days);
  const daysValid = Number.isInteger(daysNum) && daysNum >= 1 && daysNum <= 365;
  const dirty = !!data && (enabled !== data.enabled || daysNum !== data.days || planId !== data.planId);
  const plan = data?.plans.find((p) => p.id === planId);
  const planMissing = !!planId && !!data && !plan;

  const save = async () => {
    setSaving(true);
    try {
      await adminFetch('/api/admin/trial', { method: 'PUT', json: { enabled, days: daysNum, planId }, action: 'save the free trial settings' });
      toast(enabled ? `Free trial is on: ${plan?.name ?? 'the plan'} for ${daysNum} days.` : 'Free trial settings saved. Professionals don\'t see it on Plans.', 'success');
      reload();
    } catch (e) {
      toast(caughtErrorMessage(e, 'save the free trial settings'), 'error');
    }
    setSaving(false);
  };

  return (
    <AdminPage
      title="Free trial"
      description="Let professionals try a paid plan for free, once per account."
      permission="billing.read"
    >
      {error && <ErrorBanner message={error} onRetry={reload} />}
      {loading && !data ? (
        <div className="flex justify-center py-20"><Spinner /></div>
      ) : data ? (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <StatCard label="Status" value={data.enabled ? 'On' : 'Off'} hint={data.enabled ? 'Shown on Plans' : 'Hidden from Plans'} icon={<Gift className="h-4 w-4" />} />
            <StatCard label="Running now" value={num(data.stats.active)} hint="Professionals on a trial today" icon={<Timer className="h-4 w-4" />} />
            <StatCard label="Started in total" value={num(data.stats.started)} hint="Each professional gets one" icon={<Users className="h-4 w-4" />} />
          </div>

          <Section title="Settings" description="Changes apply to trials started after you save. Trials already running keep their end date.">
            <Card className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-semibold" style={{ color: 'var(--ink)' }}>Offer the free trial on Plans</div>
                  <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                    On: professionals without a plan see &ldquo;Start free trial&rdquo; on Plans. Off: it&rsquo;s hidden, but you can still start one from a
                    professional&rsquo;s page (Billing tab).
                  </p>
                </div>
                <OnOffButton on={enabled} onChange={setEnabled} label="Offer the free trial on Plans" variant="page" disabled={!editable} />
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Field label="Trial length (days)" hint="From 1 to 365. It never renews on its own.">
                  <Input type="number" min={1} max={365} step={1} value={days} disabled={!editable} onChange={(e) => setDays(e.target.value)} />
                </Field>
                <Field label="Plan the trial gives" hint="Same limits as this plan, with every therapy tool open.">
                  <Select
                    ariaLabel="Plan the trial gives"
                    value={planId}
                    onChange={setPlanId}
                    className="w-full"
                    options={[
                      { value: '', label: data.plans.length ? 'Choose a plan' : 'No paid plans yet: add one on Plans' },
                      ...(planMissing ? [{ value: planId, label: 'A plan that no longer exists' }] : []),
                      ...data.plans.map((p) => ({ value: p.id, label: `${p.name} · ${inr(p.priceMonthly)}/month${p.isActive ? '' : ' (hidden)'}` })),
                    ]}
                  />
                </Field>
              </div>

              {enabled && !planId && (
                <p className="text-xs font-semibold" style={{ color: '#b45309' }}>Choose a plan before turning the free trial on.</p>
              )}
              {editable && (
                <div className="flex justify-end">
                  <Btn
                    onClick={save}
                    loading={saving}
                    disabled={!dirty || !daysValid || (enabled && !plan)}
                    disabledReason={!dirty ? 'Nothing has changed.' : !daysValid ? 'Enter 1 to 365 days.' : 'Choose a plan first.'}
                  >
                    Save
                  </Btn>
                </div>
              )}
            </Card>
          </Section>
        </>
      ) : null}
    </AdminPage>
  );
}
