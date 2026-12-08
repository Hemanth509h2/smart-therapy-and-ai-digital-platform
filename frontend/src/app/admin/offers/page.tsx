'use client';

// Sale offers: automatic discounts (no code) on plans, therapist-built custom
// plans and top-ups between two dates. The Plans page and top-up dialog show
// the struck-through price and a badge; the server applies the offer at
// checkout. Offers and coupons don't combine: the bigger discount wins.
import { useState } from 'react';
import { Pencil, Plus, Power, PowerOff, Tag, Trash2 } from 'lucide-react';
import {
  AdminPage, Badge, Btn, Checkbox, ConfirmDialog, DataTable, EmptyState, ErrorBanner, Field, Input, Modal, Select,
  Spinner, useAdmin, useAdminQuery, type Column, type Tone,
} from '@/components/admin/kit';
import { adminFetch, fmtDate, inr, num } from '@/lib/adminApi';
import { caughtErrorMessage } from '@/lib/apiError';
import { toast } from '@/components/practice/ui';

type TopUpKind = 'SESSIONS' | 'CLIENTS' | 'AI_REPORTS' | 'STT_MINUTES';
const KIND_LABEL: Record<TopUpKind, string> = {
  SESSIONS: 'Sessions',
  CLIENTS: 'Clients',
  AI_REPORTS: 'AI reports',
  STT_MINUTES: 'Transcription minutes',
};
const KINDS = Object.keys(KIND_LABEL) as TopUpKind[];

interface Offer {
  id: string;
  name: string;
  description: string | null;
  type: 'PERCENT' | 'FLAT';
  discountValue: number;
  appliesToPlans: boolean;
  planIds: string[];
  appliesToCustomPlans: boolean;
  topUpKinds: TopUpKind[];
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean;
  createdAt: string;
  useCount: number;
  discountTotal: number;
}
interface Plan { id: string; name: string; priceMonthly: number; isActive: boolean }

const discountText = (o: Pick<Offer, 'type' | 'discountValue'>) =>
  o.type === 'PERCENT' ? `${o.discountValue}% off` : `${inr(o.discountValue)} off`;

function offerStatus(o: Offer): { label: string; tone: Tone } {
  const now = Date.now();
  if (!o.isActive) return { label: 'Disabled', tone: 'neutral' };
  if (o.endsAt && new Date(o.endsAt).getTime() <= now) return { label: 'Ended', tone: 'bad' };
  if (o.startsAt && new Date(o.startsAt).getTime() > now) return { label: 'Scheduled', tone: 'info' };
  return { label: 'Running', tone: 'good' };
}

export default function AdminOffersPage() {
  const { can } = useAdmin();
  const canWrite = can('billing.write');
  const { data, loading, error, reload } = useAdminQuery<{ offers: Offer[] }>('/api/admin/offers', 'load the offers');
  const { data: planData } = useAdminQuery<{ plans: Plan[] }>('/api/admin/plans', 'load the plans');
  const offers = data?.offers ?? [];
  const paidPlans = (planData?.plans ?? []).filter((p) => p.priceMonthly > 0);
  const planName = (id: string) => paidPlans.find((p) => p.id === id)?.name ?? 'Removed plan';

  const [editing, setEditing] = useState<Offer | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Offer | null>(null);
  const [busy, setBusy] = useState('');

  const appliesText = (o: Offer) => {
    const parts: string[] = [];
    if (o.appliesToPlans) parts.push(o.planIds.length ? o.planIds.map(planName).join(', ') : 'All paid plans');
    if (o.appliesToCustomPlans) parts.push('Custom plans');
    if (o.topUpKinds.length) parts.push(`Top-ups: ${o.topUpKinds.map((k) => KIND_LABEL[k]).join(', ')}`);
    return parts.join(' · ');
  };

  const setActive = async (o: Offer, isActive: boolean) => {
    setBusy(o.id);
    try {
      await adminFetch(`/api/admin/offers/${o.id}`, {
        method: 'PATCH',
        json: { isActive },
        action: isActive ? 'enable this offer' : 'disable this offer',
      });
      toast(isActive ? `${o.name} is enabled.` : `${o.name} is disabled.`);
      reload();
    } catch (e) {
      toast(caughtErrorMessage(e, isActive ? 'enable this offer' : 'disable this offer'), 'error');
    } finally {
      setBusy('');
    }
  };

  const columns: Column<Offer>[] = [
    {
      key: 'name',
      header: 'Offer',
      render: (o) => (
        <div className="min-w-0">
          <p className="font-bold" style={{ color: 'var(--ink)' }}>{o.name}</p>
          {o.description && <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>{o.description}</p>}
        </div>
      ),
    },
    { key: 'discount', header: 'Discount', render: (o) => discountText(o) },
    { key: 'applies', header: 'Applies to', render: (o) => <span className="text-xs">{appliesText(o)}</span> },
    {
      key: 'used',
      header: 'Orders',
      align: 'right',
      render: (o) => <span title={o.discountTotal ? `${inr(o.discountTotal)} discounted` : undefined}>{num(o.useCount)}</span>,
    },
    {
      key: 'valid',
      header: 'Runs',
      render: (o) => (
        <span className="whitespace-nowrap text-xs">
          {o.startsAt ? fmtDate(o.startsAt) : 'Now'} – {o.endsAt ? fmtDate(o.endsAt) : 'No end date'}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (o) => {
        const s = offerStatus(o);
        return <Badge tone={s.tone}>{s.label}</Badge>;
      },
    },
  ];
  if (canWrite) {
    columns.push({
      key: 'actions',
      header: '',
      align: 'right',
      render: (o) => (
        <div className="flex justify-end gap-1.5">
          <Btn size="sm" variant="ghost" aria-label={`Edit ${o.name}`} icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(o)} />
          <Btn
            size="sm"
            variant="ghost"
            loading={busy === o.id}
            aria-label={o.isActive ? `Disable ${o.name}` : `Enable ${o.name}`}
            title={o.isActive ? 'Disable' : 'Enable'}
            icon={o.isActive ? <PowerOff className="h-3.5 w-3.5" /> : <Power className="h-3.5 w-3.5" />}
            onClick={() => setActive(o, !o.isActive)}
          />
          <Btn size="sm" variant="danger" aria-label={`Delete ${o.name}`} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDeleting(o)} />
        </div>
      ),
    });
  }

  return (
    <AdminPage
      title="Offers"
      description="Sale prices that apply automatically, with no code: the Plans page and top-up dialog show the old price struck through. Offers and coupons don't combine; the bigger discount wins."
      permission="billing.read"
      actions={canWrite && <Btn icon={<Plus className="h-4 w-4" />} onClick={() => setEditing('new')}>New offer</Btn>}
    >
      {error && <ErrorBanner message={error} onRetry={reload} />}
      {loading && !data ? (
        <div className="flex justify-center py-20"><Spinner /></div>
      ) : offers.length === 0 ? (
        <EmptyState
          icon={<Tag className="h-5 w-5" />}
          title="No offers yet"
          body="Run a sale, such as 20% off every plan until the end of the month."
          action={canWrite && <Btn icon={<Plus className="h-4 w-4" />} onClick={() => setEditing('new')}>New offer</Btn>}
        />
      ) : (
        <DataTable columns={columns} rows={offers} rowKey={(o) => o.id} />
      )}

      <OfferModal offer={editing} plans={paidPlans} onClose={() => setEditing(null)} onSaved={reload} />

      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.name ?? 'offer'}?`}
        body={
          deleting?.useCount
            ? 'This offer has been used for purchases, so the server will refuse to delete it. Disable it instead.'
            : 'This permanently removes the offer. Offers already used for a purchase or request can only be disabled.'
        }
        confirmLabel="Delete"
        danger
        onConfirm={async () => {
          await adminFetch(`/api/admin/offers/${deleting!.id}`, { method: 'DELETE', action: 'delete this offer' });
          toast(`${deleting!.name} deleted.`);
          reload();
        }}
      />
    </AdminPage>
  );
}

// ─── Create / edit ──────────────────────────────────────────────────────────

const blankForm = {
  name: '',
  description: '',
  type: 'PERCENT' as Offer['type'],
  discountValue: '',
  appliesToPlans: true,
  planIds: [] as string[],
  appliesToCustomPlans: false,
  topUpKinds: [] as TopUpKind[],
  startsAt: '',
  endsAt: '',
  isActive: true,
};
type Form = typeof blankForm;

// Dates are edited as whole days; an offer runs to the end of its last day.
const toDay = (d: string | null) => (d ? new Date(d).toLocaleDateString('en-CA') : '');
const startOfDay = (s: string) => (s ? new Date(`${s}T00:00:00`).toISOString() : null);
const endOfDay = (s: string) => (s ? new Date(`${s}T23:59:59`).toISOString() : null);

function toForm(o: Offer | 'new' | null): Form {
  if (!o || o === 'new') return { ...blankForm, planIds: [], topUpKinds: [] };
  return {
    name: o.name,
    description: o.description || '',
    type: o.type,
    discountValue: String(o.discountValue),
    appliesToPlans: o.appliesToPlans,
    planIds: [...o.planIds],
    appliesToCustomPlans: o.appliesToCustomPlans,
    topUpKinds: [...o.topUpKinds],
    startsAt: toDay(o.startsAt),
    endsAt: toDay(o.endsAt),
    isActive: o.isActive,
  };
}

function OfferModal({ offer, plans, onClose, onSaved }: { offer: Offer | 'new' | null; plans: Plan[]; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState<Form>(toForm(null));
  const [saving, setSaving] = useState(false);
  const [openedFor, setOpenedFor] = useState<Offer | 'new' | null>(null);

  // Reset the form each time the modal opens for a different offer.
  if (offer !== openedFor) {
    setOpenedFor(offer);
    if (offer) setForm(toForm(offer));
  }

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));
  const togglePlan = (id: string) =>
    set('planIds', form.planIds.includes(id) ? form.planIds.filter((p) => p !== id) : [...form.planIds, id]);
  const toggleKind = (k: TopUpKind) =>
    set('topUpKinds', form.topUpKinds.includes(k) ? form.topUpKinds.filter((x) => x !== k) : [...form.topUpKinds, k]);
  const isNew = offer === 'new';

  const save = async () => {
    const value = Number(form.discountValue);
    if (form.name.trim().length < 2) { toast('Give the offer a name, such as "Diwali sale".', 'error'); return; }
    if (!Number.isInteger(value) || value < 1) { toast('Enter a whole-number discount of at least 1.', 'error'); return; }
    if (form.type === 'PERCENT' && value > 100) { toast('A percentage discount must be 1–100%.', 'error'); return; }
    if (!form.appliesToPlans && !form.appliesToCustomPlans && form.topUpKinds.length === 0) {
      toast('Choose what the offer applies to: plans, custom plans or top-ups.', 'error');
      return;
    }
    if (form.startsAt && form.endsAt && form.endsAt < form.startsAt) { toast('The last day must be on or after the first day.', 'error'); return; }
    setSaving(true);
    const json = {
      name: form.name.trim(),
      description: form.description,
      type: form.type,
      discountValue: value,
      appliesToPlans: form.appliesToPlans,
      planIds: form.appliesToPlans ? form.planIds : [],
      appliesToCustomPlans: form.appliesToCustomPlans,
      topUpKinds: form.topUpKinds,
      startsAt: startOfDay(form.startsAt),
      endsAt: endOfDay(form.endsAt),
      isActive: form.isActive,
    };
    try {
      if (isNew) await adminFetch('/api/admin/offers', { method: 'POST', json, action: 'create the offer' });
      else await adminFetch(`/api/admin/offers/${(offer as Offer).id}`, { method: 'PATCH', json, action: 'save the offer' });
      toast(isNew ? `${json.name} created.` : 'Offer saved.');
      onClose();
      onSaved();
    } catch (e) {
      toast(caughtErrorMessage(e, isNew ? 'create the offer' : 'save the offer'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={!!offer}
      onClose={onClose}
      title={isNew ? 'New offer' : `Edit ${(offer as Offer | null)?.name ?? 'offer'}`}
      footer={
        <>
          <Btn variant="ghost" onClick={onClose}>Cancel</Btn>
          <Btn onClick={save} loading={saving}>{isNew ? 'Create offer' : 'Save changes'}</Btn>
        </>
      }
    >
      <Field label="Name" hint="Shown on the badge next to the sale price.">
        <Input value={form.name} maxLength={60} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Diwali sale" />
      </Field>
      <Field label="Description (optional)">
        <Input value={form.description} maxLength={200} onChange={(e) => set('description', e.target.value)} placeholder="e.g. 20% off every plan this month" />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Discount type">
          <Select
            value={form.type}
            onChange={(v) => set('type', v as Offer['type'])}
            options={[{ value: 'PERCENT', label: 'Percentage (%)' }, { value: 'FLAT', label: 'Flat amount (₹)' }]}
            className="w-full"
          />
        </Field>
        <Field label={form.type === 'PERCENT' ? 'Percent off' : 'Rupees off'} hint={form.type === 'FLAT' ? 'Off each order (a whole term, or one top-up).' : undefined}>
          <Input type="number" min={1} max={form.type === 'PERCENT' ? 100 : undefined} value={form.discountValue} onChange={(e) => set('discountValue', e.target.value)} />
        </Field>
        <Field label="First day (optional)" hint="Blank = starts now.">
          <Input type="date" value={form.startsAt} onChange={(e) => set('startsAt', e.target.value)} />
        </Field>
        <Field label="Last day (optional)" hint="Runs through this day. Blank = no end.">
          <Input type="date" value={form.endsAt} onChange={(e) => set('endsAt', e.target.value)} />
        </Field>
      </div>
      <Field label="Plans">
        <Checkbox checked={form.appliesToPlans} onChange={(v) => set('appliesToPlans', v)} label="Catalog plans" />
        {form.appliesToPlans && (
          plans.length === 0 ? (
            <p className="mt-2 text-sm" style={{ color: 'var(--ink-muted)' }}>No paid plans yet.</p>
          ) : (
            <>
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2 pl-6">
                {plans.map((p) => (
                  <Checkbox
                    key={p.id}
                    checked={form.planIds.includes(p.id)}
                    onChange={() => togglePlan(p.id)}
                    label={`${p.name}${p.isActive ? '' : ' (archived)'}`}
                  />
                ))}
              </div>
              {form.planIds.length === 0 && (
                <p className="mt-1 pl-6 text-xs" style={{ color: 'var(--ink-muted)' }}>None ticked = every paid plan.</p>
              )}
            </>
          )
        )}
        <div className="mt-2">
          <Checkbox checked={form.appliesToCustomPlans} onChange={(v) => set('appliesToCustomPlans', v)} label="Custom plans professionals build" />
        </div>
      </Field>
      <Field label="Top-ups" hint="Packs and custom amounts of the ticked kinds. A top-up never goes below ₹1.">
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {KINDS.map((k) => (
            <Checkbox key={k} checked={form.topUpKinds.includes(k)} onChange={() => toggleKind(k)} label={KIND_LABEL[k]} />
          ))}
        </div>
      </Field>
      <Checkbox checked={form.isActive} onChange={(v) => set('isActive', v)} label="Enabled" />
    </Modal>
  );
}
