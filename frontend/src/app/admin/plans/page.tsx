'use client';

import React, { useState } from 'react';
import { Archive, ArchiveRestore, Check, Layers, Pencil, Plus, Trash2, UserRound, X } from 'lucide-react';
import {
  AdminPage, Badge, Btn, Card, Checkbox, ConfirmDialog, EmptyState, ErrorBanner, Field, Input, Modal, Spinner,
  SearchInput, Select, Textarea, useAdmin, useAdminQuery,
} from '@/components/admin/kit';
import { adminFetch, inr, num } from '@/lib/adminApi';
import { caughtErrorMessage } from '@/lib/apiError';
import { toast } from '@/components/practice/ui';
import { TopUpPacksSection } from '@/components/admin/TopUpAdmin';

interface Plan {
  id: string;
  name: string;
  description: string | null;
  priceMonthly: number;
  durationMonths: number;
  toolQuota: number | null;
  isActive: boolean;
  sortOrder: number;
  features: string[];
  maxClients: number | null;
  maxSessionsPerMonth: number | null;
  maxAiReportsPerMonth: number | null;
  maxSttMinutesPerMonth: number | null;
  ttsIncluded: boolean;
  subscriberCount: number;
  requestCount: number;
  pendingRequestCount: number;
  // Set on a therapist-specific plan: the one professional who sees it.
  owner: { id: string; name: string } | null;
}

const MAX_FEATURES = 10;
const MAX_FEATURE_LENGTH = 120;

const blankForm = {
  name: '',
  description: '',
  priceMonthly: '',
  durationMonths: '1',
  toolQuota: '',
  unlimited: false,
  sortOrder: '0',
  isActive: true,
  features: [] as string[],
  // Usage limits as typed; blank = unlimited.
  maxClients: '',
  maxSessionsPerMonth: '',
  maxAiReportsPerMonth: '',
  maxSttMinutesPerMonth: '',
  ttsIncluded: true,
  // Therapist-specific plan: the professional it's for; '' = everyone (catalog).
  ownerId: '',
  ownerName: '',
};
type Form = typeof blankForm;

type Limits = { maxClients: number | null; maxSessionsPerMonth: number | null; maxAiReportsPerMonth: number | null; maxSttMinutesPerMonth: number | null; ttsIncluded: boolean };

const limitText = (n: number | null, unit: string, unlimited: string) =>
  n == null ? unlimited : `${n.toLocaleString('en-IN')} ${unit}`;

// Same fallback bullets the therapist /plans page shows when a plan has no
// features of its own — keep in sync with planFeatures() in app/plans/page.tsx.
function builtInFeatures(toolQuota: number | null, limits: Limits) {
  return [
    toolQuota == null ? 'Every therapy tool, including new ones' : `Any ${toolQuota} therapy tools you choose`,
    limitText(limits.maxClients, limits.maxClients === 1 ? 'active client' : 'active clients', 'Unlimited clients'),
    limitText(limits.maxSessionsPerMonth, 'sessions a month', 'Unlimited sessions'),
    limitText(limits.maxAiReportsPerMonth, 'AI session reports a month', 'Unlimited AI session reports'),
    limitText(limits.maxSttMinutesPerMonth, 'live-transcription minutes a month', 'Unlimited live transcription'),
    ...(limits.ttsIncluded ? ['Voice: spoken modules and read-aloud translation'] : []),
    'Session notes',
    'Progress tracking with PDF/CSV export',
    'Monthly or 3-month terms',
  ];
}

export default function AdminPlansPage() {
  const { can } = useAdmin();
  const canWrite = can('billing.write');
  const { data, loading, error, reload } = useAdminQuery<{ plans: Plan[] }>('/api/admin/plans');
  const plans = data?.plans ?? [];

  const [editing, setEditing] = useState<Plan | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Plan | null>(null);
  const [busy, setBusy] = useState('');

  const setArchived = async (p: Plan, archived: boolean) => {
    setBusy(p.id);
    try {
      await adminFetch(`/api/admin/plans/${p.id}`, {
        method: 'PATCH',
        json: { isActive: !archived },
        action: archived ? 'archive this plan' : 'restore this plan',
      });
      toast(archived ? `${p.name} was archived.` : `${p.name} is live again.`);
      reload();
    } catch (e) {
      toast(caughtErrorMessage(e, archived ? 'archive this plan' : 'restore this plan'), 'error');
    } finally {
      setBusy('');
    }
  };

  return (
    <AdminPage
      title="Plans"
      description="The plans professionals can buy (paid plans check out through Cashfree) or request. Free plans are requested and approved by an admin on the Subscriptions page. A plan made for one professional is shown only to them."
      permission="billing.read"
      actions={canWrite && <Btn icon={<Plus className="h-4 w-4" />} onClick={() => setEditing('new')}>New plan</Btn>}
    >
      {error && <ErrorBanner message={error} onRetry={reload} />}
      {loading && !data ? (
        <div className="flex justify-center py-20"><Spinner /></div>
      ) : plans.length === 0 ? (
        <EmptyState icon={<Layers className="h-5 w-5" />} title="No plans yet" body="Create the first plan so professionals have something to request." />
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {plans.map((p) => (
            <Card key={p.id} className="flex flex-col gap-3" style={p.isActive ? undefined : { opacity: 0.75 }}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="font-heading text-xl" style={{ color: 'var(--ink)' }}>{p.name}</h3>
                  <p className="text-sm" style={{ color: 'var(--ink-muted)' }}>{p.description || 'No description'}</p>
                  {p.owner && (
                    <p className="mt-1 inline-flex items-center gap-1 text-xs font-semibold" style={{ color: 'var(--sage)' }}>
                      <UserRound className="h-3.5 w-3.5" /> Only for {p.owner.name}
                    </p>
                  )}
                </div>
                <Badge tone={p.isActive ? 'good' : 'neutral'}>{p.isActive ? 'Active' : 'Archived'}</Badge>
              </div>
              <div className="font-heading text-2xl" style={{ color: 'var(--ink)' }}>
                {p.priceMonthly === 0 ? 'Free' : inr(p.priceMonthly)}
                {p.priceMonthly > 0 && <span className="text-sm font-medium" style={{ color: 'var(--ink-muted)' }}> /mo</span>}
              </div>
              <dl className="grid grid-cols-2 gap-2 text-sm">
                <Stat label="Tools" value={p.toolQuota == null ? 'Unlimited' : num(p.toolQuota)} />
                <Stat label="Default term" value={`${p.durationMonths} mo`} />
                <Stat label="Clients" value={p.maxClients == null ? 'Unlimited' : num(p.maxClients)} />
                <Stat label="Sessions / mo" value={p.maxSessionsPerMonth == null ? 'Unlimited' : num(p.maxSessionsPerMonth)} />
                <Stat label="AI reports / mo" value={p.maxAiReportsPerMonth == null ? 'Unlimited' : num(p.maxAiReportsPerMonth)} />
                <Stat label="Transcription / mo" value={p.maxSttMinutesPerMonth == null ? 'Unlimited' : `${num(p.maxSttMinutesPerMonth)} min`} />
                <Stat label="Voice (TTS)" value={p.ttsIncluded ? 'Included' : 'Not included'} />
                <Stat label="Subscribers" value={num(p.subscriberCount)} />
                <Stat label="Requests" value={p.pendingRequestCount ? `${num(p.requestCount)} (${num(p.pendingRequestCount)} pending)` : num(p.requestCount)} />
              </dl>
              <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                {p.features.length ? `${p.features.length} custom feature${p.features.length === 1 ? '' : 's'}` : 'Using the built-in feature list'} · sort {p.sortOrder}
              </p>
              {canWrite && (
                <div className="mt-auto flex flex-wrap gap-2 pt-1">
                  <Btn size="sm" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(p)}>Edit</Btn>
                  <Btn
                    size="sm"
                    variant="ghost"
                    loading={busy === p.id}
                    icon={p.isActive ? <Archive className="h-3.5 w-3.5" /> : <ArchiveRestore className="h-3.5 w-3.5" />}
                    onClick={() => setArchived(p, p.isActive)}
                  >
                    {p.isActive ? 'Archive' : 'Unarchive'}
                  </Btn>
                  <Btn size="sm" variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDeleting(p)}>Delete</Btn>
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      <PlanModal plan={editing} onClose={() => setEditing(null)} onSaved={reload} />

      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.name ?? 'plan'}?`}
        body={
          deleting && (deleting.subscriberCount || deleting.requestCount)
            ? `${deleting.subscriberCount ? `${num(deleting.subscriberCount)} professional${deleting.subscriberCount === 1 ? ' is' : 's are'} on this plan now. ` : ''}It will disappear from every list and can't be bought or renewed again. Anyone on it keeps it until their paid term ends, and past subscriptions and payments stay in the records.${deleting.pendingRequestCount ? ' Requests still waiting for it are declined.' : ''} This can't be undone.`
            : 'This permanently removes the plan. Nobody has bought or requested it.'
        }
        confirmLabel="Delete plan"
        danger
        onConfirm={async () => {
          const res = await adminFetch<{ requestsDeclined?: number }>(`/api/admin/plans/${deleting!.id}`, { method: 'DELETE', action: 'delete this plan' });
          const declined = res?.requestsDeclined ?? 0;
          toast(`${deleting!.name} was deleted.${declined ? ` ${declined} waiting request${declined === 1 ? ' was' : 's were'} declined.` : ''}`);
          reload();
        }}
      />

      <TopUpPacksSection />
    </AdminPage>
  );
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="rounded-lg px-3 py-2" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
      <dt className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: 'var(--ink-muted)' }}>{label}</dt>
      <dd className="font-semibold" style={{ color: 'var(--ink)' }}>{value}</dd>
    </div>
  );
}

// ─── Create / edit, with a live preview of the therapist card ───────────────

function toForm(p: Plan | 'new' | null): Form {
  if (!p || p === 'new') return { ...blankForm, features: [] };
  return {
    name: p.name,
    description: p.description || '',
    priceMonthly: String(p.priceMonthly),
    durationMonths: String(p.durationMonths),
    toolQuota: p.toolQuota == null ? '' : String(p.toolQuota),
    unlimited: p.toolQuota == null,
    sortOrder: String(p.sortOrder),
    isActive: p.isActive,
    features: [...p.features],
    maxClients: p.maxClients == null ? '' : String(p.maxClients),
    maxSessionsPerMonth: p.maxSessionsPerMonth == null ? '' : String(p.maxSessionsPerMonth),
    maxAiReportsPerMonth: p.maxAiReportsPerMonth == null ? '' : String(p.maxAiReportsPerMonth),
    maxSttMinutesPerMonth: p.maxSttMinutesPerMonth == null ? '' : String(p.maxSttMinutesPerMonth),
    ttsIncluded: p.ttsIncluded !== false,
    ownerId: p.owner?.id ?? '',
    ownerName: p.owner?.name ?? '',
  };
}

function PlanModal({ plan, onClose, onSaved }: { plan: Plan | 'new' | null; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState<Form>(toForm(null));
  const [saving, setSaving] = useState(false);
  const [openedFor, setOpenedFor] = useState<Plan | 'new' | null>(null);

  // Reset the form each time the modal opens for a different plan.
  if (plan !== openedFor) {
    setOpenedFor(plan);
    if (plan) setForm(toForm(plan));
  }

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));
  const setFeature = (i: number, v: string) => set('features', form.features.map((f, j) => (j === i ? v : f)));
  const isNew = plan === 'new';

  const save = async () => {
    if (!form.name.trim()) { toast('Name is required.', 'error'); return; }
    if (!form.unlimited && !(Number(form.toolQuota) >= 1)) { toast('Enter a tool quota of at least 1, or tick Unlimited.', 'error'); return; }
    const limitFields = [
      ['maxClients', 'Client limit'],
      ['maxSessionsPerMonth', 'Sessions per month'],
      ['maxAiReportsPerMonth', 'AI reports per month'],
      ['maxSttMinutesPerMonth', 'Transcription minutes per month'],
    ] as const;
    for (const [key, label] of limitFields) {
      const v = form[key].trim();
      if (v && !(Number.isInteger(Number(v)) && Number(v) >= 0)) {
        toast(`${label} must be a whole number, or blank for unlimited.`, 'error');
        return;
      }
    }
    if (form.ownerId === PICKING) { toast('Pick the professional this plan is for, or choose Everyone.', 'error'); return; }
    const features = form.features.map((f) => f.trim()).filter(Boolean);
    if (features.some((f) => f.length > MAX_FEATURE_LENGTH)) { toast(`Each feature must be ${MAX_FEATURE_LENGTH} characters or fewer.`, 'error'); return; }
    setSaving(true);
    const json = {
      name: form.name.trim(),
      description: form.description,
      priceMonthly: Number(form.priceMonthly) || 0,
      durationMonths: Number(form.durationMonths) || 1,
      toolQuota: form.unlimited ? null : Number(form.toolQuota),
      sortOrder: Number(form.sortOrder) || 0,
      isActive: form.isActive,
      features,
      ...parseLimits(form),
      ownerTherapistId: form.ownerId || null,
    };
    try {
      if (isNew) await adminFetch('/api/admin/plans', { method: 'POST', json, action: 'create the plan' });
      else await adminFetch(`/api/admin/plans/${(plan as Plan).id}`, { method: 'PATCH', json, action: 'save the plan' });
      toast(isNew ? `${form.name.trim()} plan created.` : `${form.name.trim()} plan saved.`);
      onClose();
      onSaved();
    } catch (e) {
      toast(caughtErrorMessage(e, isNew ? 'create the plan' : 'save the plan'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const quota = form.unlimited ? null : Number(form.toolQuota) || 0;
  const price = Number(form.priceMonthly) || 0;
  const custom = form.features.map((f) => f.trim()).filter(Boolean);
  const previewFeatures = custom.length ? custom : builtInFeatures(quota, parseLimits(form));

  return (
    <Modal
      open={!!plan}
      onClose={onClose}
      wide
      title={isNew ? 'New plan' : `Edit ${(plan as Plan | null)?.name ?? 'plan'}`}
      footer={
        <>
          <Btn variant="ghost" onClick={onClose}>Cancel</Btn>
          <Btn onClick={save} loading={saving}>{isNew ? 'Create plan' : 'Save changes'}</Btn>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-5 md:grid-cols-[1fr_260px]">
        <div className="space-y-3">
          <Field label="Name">
            <Input value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Pro" />
          </Field>
          <Field label="Description">
            <Textarea rows={2} value={form.description} onChange={(e) => set('description', e.target.value)} />
          </Field>
          <Field label="Who can see it" hint="A plan made for one professional appears only on their Plans page, and only they can buy it.">
            <OwnerPicker
              ownerId={form.ownerId}
              ownerName={form.ownerName}
              onChange={(id, name) => setForm((f) => ({ ...f, ownerId: id, ownerName: name }))}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Price per month (₹)" hint="Shown to professionals; nothing is charged here.">
              <Input type="number" min={0} value={form.priceMonthly} onChange={(e) => set('priceMonthly', e.target.value)} />
            </Field>
            <Field label="Default term">
              <Select
                ariaLabel="Default term"
                value={form.durationMonths === '3' ? '3' : '1'}
                onChange={(v) => set('durationMonths', v)}
                options={[{ value: '1', label: 'Monthly' }, { value: '3', label: '3 months' }]}
              />
            </Field>
            <Field label="Tool quota">
              <Input type="number" min={1} value={form.toolQuota} disabled={form.unlimited} onChange={(e) => set('toolQuota', e.target.value)} />
            </Field>
            <Field label="Sort order">
              <Input type="number" value={form.sortOrder} onChange={(e) => set('sortOrder', e.target.value)} />
            </Field>
          </div>
          <Field label="Usage limits" hint="Leave a box blank for unlimited.">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <LimitInput label="Active clients" value={form.maxClients} onChange={(v) => set('maxClients', v)} />
              <LimitInput label="Sessions / month" value={form.maxSessionsPerMonth} onChange={(v) => set('maxSessionsPerMonth', v)} />
              <LimitInput label="AI reports / month" value={form.maxAiReportsPerMonth} onChange={(v) => set('maxAiReportsPerMonth', v)} />
              <LimitInput label="Live-transcription (STT) minutes / month" value={form.maxSttMinutesPerMonth} onChange={(v) => set('maxSttMinutesPerMonth', v)} />
            </div>
          </Field>
          <div className="flex flex-wrap gap-4">
            <Checkbox checked={form.unlimited} onChange={(v) => set('unlimited', v)} label="Unlimited (all tools)" />
            <Checkbox checked={form.isActive} onChange={(v) => set('isActive', v)} label="Active (visible to professionals)" />
            <Checkbox checked={form.ttsIncluded} onChange={(v) => set('ttsIncluded', v)} label="Voice (TTS): spoken modules and read-aloud translation" />
          </div>

          <Field label={`Features (${custom.length}/${MAX_FEATURES})`} hint="Bullet points on the plan card. Leave empty to use the built-in list.">
            <div className="space-y-2">
              {form.features.map((f, i) => (
                <div key={i} className="flex items-center gap-2">
                  <Input value={f} maxLength={MAX_FEATURE_LENGTH} onChange={(e) => setFeature(i, e.target.value)} aria-label={`Feature ${i + 1}`} />
                  <Btn
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove feature ${i + 1}`}
                    icon={<X className="h-3.5 w-3.5" />}
                    onClick={() => set('features', form.features.filter((_, j) => j !== i))}
                  />
                </div>
              ))}
              <Btn
                size="sm"
                variant="ghost"
                icon={<Plus className="h-3.5 w-3.5" />}
                disabled={form.features.length >= MAX_FEATURES}
                onClick={() => set('features', [...form.features, ''])}
              >
                Add feature
              </Btn>
            </div>
          </Field>
        </div>

        <div>
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--ink-muted)' }}>Preview</p>
          <div className="space-y-3 rounded-2xl p-4" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
            {!form.isActive && <Badge>Hidden — archived</Badge>}
            {form.ownerId && form.ownerId !== PICKING && <Badge tone="good">Made for you</Badge>}
            <div>
              <p className="font-heading text-lg" style={{ color: 'var(--ink)' }}>{form.name.trim() || 'Plan name'}</p>
              <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>{form.description.trim() || 'Everything your practice needs to run its day.'}</p>
            </div>
            <div>
              <p className="font-heading text-2xl" style={{ color: 'var(--ink)' }}>{price === 0 ? 'Free' : inr(price)}</p>
              <p className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>{price === 0 ? 'no charge' : 'per month, billed monthly'}</p>
            </div>
            <ul className="space-y-1.5">
              {previewFeatures.map((f, i) => (
                <li key={i} className="flex items-start gap-2 text-xs" style={{ color: 'var(--ink)' }}>
                  <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: 'var(--sage)' }} />
                  <span className="break-words">{f}</span>
                </li>
              ))}
            </ul>
            <div className="rounded-xl py-2 text-center text-xs font-semibold" style={{ background: 'var(--sage)', color: 'var(--on-sage, #fff)' }}>
              Request {form.name.trim() || 'plan'}
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// Form value while "One professional" is chosen but nobody is picked yet.
const PICKING = '__picking__';

interface ProRow { id: string; name: string; email: string }

/** Everyone (catalog plan) or one professional, found by name or email. */
function OwnerPicker({ ownerId, ownerName, onChange }: { ownerId: string; ownerName: string; onChange: (id: string, name: string) => void }) {
  const [q, setQ] = useState('');
  const picking = ownerId === PICKING;
  const { data, loading, error } = useAdminQuery<{ professionals: ProRow[] }>(
    picking ? `/api/admin/professionals?pageSize=20&sort=name&dir=asc&q=${encodeURIComponent(q.trim())}` : null,
    'load the professionals',
  );
  const rows = data?.professionals ?? [];

  return (
    <div className="space-y-2">
      <Select
        ariaLabel="Who can see it"
        value={ownerId ? 'one' : 'all'}
        onChange={(v) => (v === 'all' ? onChange('', '') : onChange(PICKING, ''))}
        options={[{ value: 'all', label: 'Everyone (catalog plan)' }, { value: 'one', label: 'One professional' }]}
      />
      {ownerId && !picking && (
        <div className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-sm" style={{ background: 'var(--sage-light)', color: 'var(--ink)' }}>
          <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold">
            <UserRound className="h-4 w-4 shrink-0" style={{ color: 'var(--sage)' }} />
            <span className="truncate">{ownerName || 'Selected professional'}</span>
          </span>
          <Btn size="sm" variant="ghost" onClick={() => onChange(PICKING, '')}>Change</Btn>
        </div>
      )}
      {picking && (
        <div className="space-y-2">
          <SearchInput value={q} onChange={setQ} placeholder="Search professionals by name or email" />
          {error ? (
            <p className="text-xs" style={{ color: '#b91c1c' }}>{error}</p>
          ) : loading && !data ? (
            <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>Loading professionals…</p>
          ) : rows.length === 0 ? (
            <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>No professionals match.</p>
          ) : (
            <ul className="max-h-48 divide-y overflow-y-auto rounded-xl border" style={{ borderColor: 'var(--glass-border)' }}>
              {rows.map((r) => (
                <li key={r.id}>
                  <button
                    type="button"
                    onClick={() => onChange(r.id, r.name || r.email)}
                    className="w-full px-3 py-2 text-left text-sm hover:bg-[var(--sage-light)]"
                    style={{ color: 'var(--ink)' }}
                  >
                    <span className="font-semibold">{r.name || 'Unnamed professional'}</span>
                    {r.email && <span className="ml-2 text-xs" style={{ color: 'var(--ink-muted)' }}>{r.email}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// Blank boxes mean unlimited (null).
function parseLimits(form: Form): Limits {
  const v = (s: string) => (s.trim() === '' ? null : Number(s));
  return {
    maxClients: v(form.maxClients),
    maxSessionsPerMonth: v(form.maxSessionsPerMonth),
    maxAiReportsPerMonth: v(form.maxAiReportsPerMonth),
    maxSttMinutesPerMonth: v(form.maxSttMinutesPerMonth),
    ttsIncluded: form.ttsIncluded,
  };
}

function LimitInput({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="space-y-1">
      <span className="block text-xs font-semibold" style={{ color: 'var(--ink-muted)' }}>{label}</span>
      <Input type="number" min={0} step={1} inputMode="numeric" placeholder="Unlimited" value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}
