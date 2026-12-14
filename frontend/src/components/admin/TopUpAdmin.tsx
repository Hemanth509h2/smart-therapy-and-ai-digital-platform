'use client';

// Admin screens for top-ups (extra sessions, clients, AI reports a professional
// buys at a plan limit; backend-express/src/routes/admin/top-ups.ts):
//   TopUpPacksSection     the packs on sale (admin Plans page)
//   TopUpRequestsSection  requests to approve and recent purchases (Subscriptions page)
import React, { useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import {
  Badge, Btn, Card, Checkbox, ConfirmDialog, ErrorBanner, Field, Input, Modal, Section, Select, Spinner,
  useAdmin, useAdminQuery,
} from '@/components/admin/kit';
import { adminFetch, inr, num } from '@/lib/adminApi';
import { caughtErrorMessage } from '@/lib/apiError';
import { toast } from '@/components/practice/ui';

type Kind = 'SESSIONS' | 'CLIENTS' | 'AI_REPORTS' | 'STT_MINUTES';
const KIND_LABEL: Record<Kind, string> = {
  SESSIONS: 'Sessions',
  CLIENTS: 'Clients',
  AI_REPORTS: 'AI reports',
  STT_MINUTES: 'Transcription minutes',
};
const KIND_HINT: Record<Kind, string> = {
  SESSIONS: 'Extra sessions for the calendar month they are bought in.',
  CLIENTS: 'Extra clients until the professional’s plan term ends.',
  AI_REPORTS: 'Extra AI session reports for the calendar month they are bought in.',
  STT_MINUTES: 'Extra live-transcription minutes for the calendar month they are bought in.',
};

interface Pack {
  id: string;
  kind: Kind;
  amount: number;
  price: number;
  name: string | null;
  isActive: boolean;
  sortOrder: number;
  label: string;
  soldCount: number;
}

export function TopUpPacksSection() {
  const { can } = useAdmin();
  const canWrite = can('billing.write');
  const { data, loading, error, reload } = useAdminQuery<{ packs: Pack[] }>('/api/admin/top-up-packs');
  const packs = data?.packs ?? [];
  const [editing, setEditing] = useState<Pack | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Pack | null>(null);

  return (
    <Section
      className="mt-8"
      title="Top-ups"
      description="Packs professionals can buy when they reach a plan limit. Offered only for limits their plan has (not unlimited, not 0). Approval before payment is a setting under Settings › Billing."
      actions={canWrite && <Btn size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => setEditing('new')}>New top-up</Btn>}
    >
      {error && <ErrorBanner message={error} onRetry={reload} />}
      {loading && !data ? (
        <div className="flex justify-center py-8"><Spinner /></div>
      ) : packs.length === 0 ? (
        <p className="text-sm" style={{ color: 'var(--ink-muted)' }}>No top-ups yet. Professionals at a limit can only upgrade their plan.</p>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {packs.map((p) => (
            <Card key={p.id} className="flex flex-col gap-2" style={p.isActive ? undefined : { opacity: 0.7 }}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: 'var(--ink-muted)' }}>{KIND_LABEL[p.kind]}</div>
                  <h3 className="font-heading text-lg" style={{ color: 'var(--ink)' }}>{p.name || p.label}</h3>
                  {p.name && <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>{p.label}</p>}
                </div>
                <Badge tone={p.isActive ? 'good' : 'neutral'}>{p.isActive ? 'On sale' : 'Hidden'}</Badge>
              </div>
              <div className="font-heading text-xl" style={{ color: 'var(--ink)' }}>{inr(p.price)}</div>
              <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>{num(p.soldCount)} in use now · sort {p.sortOrder}</p>
              {canWrite && (
                <div className="mt-auto flex gap-2 pt-1">
                  <Btn size="sm" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(p)}>Edit</Btn>
                  <Btn size="sm" variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDeleting(p)}>Delete</Btn>
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      <PackModal pack={editing} onClose={() => setEditing(null)} onSaved={reload} />
      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.name || deleting?.label || 'top-up'}?`}
        body="It is taken off sale. Top-ups already bought or requested with it keep working."
        confirmLabel="Delete"
        danger
        onConfirm={async () => {
          await adminFetch(`/api/admin/top-up-packs/${deleting!.id}`, { method: 'DELETE', action: 'delete this top-up' });
          toast('Top-up deleted.');
          reload();
        }}
      />
    </Section>
  );
}

function PackModal({ pack, onClose, onSaved }: { pack: Pack | 'new' | null; onClose: () => void; onSaved: () => void }) {
  const open = pack !== null;
  const existing = pack && pack !== 'new' ? pack : null;
  const [form, setForm] = useState({ kind: 'SESSIONS' as Kind, amount: '5', price: '', name: '', isActive: true, sortOrder: '0' });
  const [saving, setSaving] = useState(false);
  const [lastPack, setLastPack] = useState<typeof pack>(null);
  if (pack !== lastPack) {
    // Reset the form whenever a different pack (or "new") is opened.
    setLastPack(pack);
    if (pack) {
      setForm(existing
        ? { kind: existing.kind, amount: String(existing.amount), price: String(existing.price), name: existing.name ?? '', isActive: existing.isActive, sortOrder: String(existing.sortOrder) }
        : { kind: 'SESSIONS', amount: '5', price: '', name: '', isActive: true, sortOrder: '0' });
    }
  }
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    setSaving(true);
    try {
      const json = {
        kind: form.kind,
        amount: Number(form.amount),
        price: Number(form.price),
        name: form.name.trim() || null,
        isActive: form.isActive,
        sortOrder: Number(form.sortOrder) || 0,
      };
      await adminFetch(existing ? `/api/admin/top-up-packs/${existing.id}` : '/api/admin/top-up-packs', {
        method: existing ? 'PATCH' : 'POST',
        json,
        action: 'save this top-up',
      });
      toast(existing ? 'Top-up saved.' : 'Top-up created.');
      onSaved();
      onClose();
    } catch (e) {
      toast(caughtErrorMessage(e, 'save this top-up'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={existing ? 'Edit top-up' : 'New top-up'}
      description={KIND_HINT[form.kind]}
      footer={
        <>
          <Btn variant="ghost" onClick={onClose}>Cancel</Btn>
          <Btn onClick={save} loading={saving}>{existing ? 'Save' : 'Create'}</Btn>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="Adds">
          <Select
            ariaLabel="What the top-up adds"
            value={form.kind}
            onChange={(v) => set('kind', v as Kind)}
            options={(Object.keys(KIND_LABEL) as Kind[]).map((k) => ({ value: k, label: KIND_LABEL[k] }))}
          />
        </Field>
        <Field label="How many">
          <Input type="number" min={1} value={form.amount} onChange={(e) => set('amount', e.target.value)} />
        </Field>
        <Field label="Price (₹)" hint="Charged once through Cashfree. At least ₹1.">
          <Input type="number" min={1} value={form.price} onChange={(e) => set('price', e.target.value)} />
        </Field>
        <Field label="Sort order">
          <Input type="number" value={form.sortOrder} onChange={(e) => set('sortOrder', e.target.value)} />
        </Field>
      </div>
      <div className="mt-3 space-y-3">
        <Field label="Name (optional)" hint="Shown instead of “5 extra sessions”, e.g. “Busy week pack”.">
          <Input value={form.name} maxLength={80} onChange={(e) => set('name', e.target.value)} />
        </Field>
        <Checkbox checked={form.isActive} onChange={(v) => set('isActive', v)} label="On sale to professionals" />
      </div>
    </Modal>
  );
}

interface TopUpReq {
  id: string;
  therapistId: string;
  therapistName: string;
  label: string;
  price: number;
  status: 'PENDING' | 'AWAITING_PAYMENT' | 'ACTIVE';
  note: string | null;
  createdAt: string;
  activatedAt: string | null;
  expiresAt: string | null;
}

const fmt = (d: string | null) => (d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');

export function TopUpRequestsSection() {
  const { can } = useAdmin();
  const canWrite = can('billing.write');
  const { data, error, reload } = useAdminQuery<{ requests: TopUpReq[]; recent: TopUpReq[] }>('/api/admin/top-ups');
  const [busy, setBusy] = useState('');
  if (!data && !error) return null;

  const review = async (t: TopUpReq, action: 'approve' | 'reject') => {
    setBusy(t.id + action);
    try {
      await adminFetch(`/api/admin/top-ups/${t.id}`, { method: 'POST', json: { action }, action: `${action} this top-up` });
      toast(action === 'approve' ? `Approved. ${t.therapistName} can now pay for it.` : 'Top-up request rejected.');
      reload();
    } catch (e) {
      toast(caughtErrorMessage(e, `${action} this top-up`), 'error');
    } finally {
      setBusy('');
    }
  };

  const requests = data?.requests ?? [];
  const recent = data?.recent ?? [];
  return (
    <Section
      className="mt-8"
      title="Top-ups"
      description="Extra sessions, clients and AI reports bought at a plan limit. Requests appear here while Settings › Billing › “Admin approves top-ups” is on."
    >
      {error && <ErrorBanner message={error} onRetry={reload} />}
      {requests.length > 0 && (
        <div className="mb-4 space-y-2">
          {requests.map((t) => (
            <Card key={t.id} className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-semibold" style={{ color: 'var(--ink)' }}>{t.therapistName || 'A professional'} · {t.label}</div>
                <div className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                  {inr(t.price)} · requested {fmt(t.createdAt)}{t.note ? ` · “${t.note}”` : ''}
                </div>
              </div>
              <Badge tone={t.status === 'PENDING' ? 'warn' : 'info'}>{t.status === 'PENDING' ? 'Waiting for approval' : 'Approved, awaiting payment'}</Badge>
              {canWrite && (
                <div className="flex gap-2">
                  {t.status === 'PENDING' && (
                    <Btn size="sm" loading={busy === t.id + 'approve'} onClick={() => review(t, 'approve')}>Approve</Btn>
                  )}
                  <Btn size="sm" variant="danger" loading={busy === t.id + 'reject'} onClick={() => review(t, 'reject')}>
                    {t.status === 'PENDING' ? 'Reject' : 'Revoke'}
                  </Btn>
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
      {recent.length === 0 ? (
        requests.length === 0 && <p className="text-sm" style={{ color: 'var(--ink-muted)' }}>No top-ups bought yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide" style={{ color: 'var(--ink-muted)' }}>
                <th className="py-2 pr-3">Professional</th><th className="py-2 pr-3">Top-up</th><th className="py-2 pr-3">Paid</th>
                <th className="py-2 pr-3">Started</th><th className="py-2">Until</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((t) => (
                <tr key={t.id} style={{ borderTop: '1px solid var(--glass-border)', color: 'var(--ink)' }}>
                  <td className="py-2 pr-3">{t.therapistName}</td>
                  <td className="py-2 pr-3">{t.label}</td>
                  <td className="py-2 pr-3">{inr(t.price)}</td>
                  <td className="py-2 pr-3">{fmt(t.activatedAt)}</td>
                  <td className="py-2">{t.expiresAt ? fmt(new Date(new Date(t.expiresAt).getTime() - 1).toISOString()) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}
