'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, AtSign, CircleHelp, Plus, RotateCcw, Save, Send, Server, ShieldCheck, Users, X } from 'lucide-react';
import { AdminPage, Badge, Btn, Card, EmptyState, ErrorBanner, Input, Section, Spinner, useAdminQuery, type Tone } from '@/components/admin/kit';
import { toast } from '@/components/practice/ui';
import { adminFetch, fmtDateTime } from '@/lib/adminApi';
import { caughtErrorMessage } from '@/lib/apiError';

type Source = 'admin' | 'env' | 'inherited' | 'fallback' | 'none';
interface MailFieldRow {
  key: string;
  env: string;
  type: 'from' | 'list';
  value: string;
  envValue: string;
  effective: string;
  source: Source;
  updatedAt: string | null;
  updatedBy: string | null;
}
interface MailData {
  fields: MailFieldRow[];
  smtp: { configured: boolean; user: string | null };
  supportEmail: string;
  you: string | null;
  /** Only super admins may change addresses; others see them read-only. */
  canEdit?: boolean;
}

// Keys and meanings come from backend lib/core/mailSettings.ts and .env.example.
const KINDS: { kind: string; label: string; hint: string }[] = [
  { kind: 'support', label: 'Support', hint: 'Helpdesk tickets and admin replies to tickets.' },
  { kind: 'billing', label: 'Billing', hint: 'Plan requests, approvals, receipts, failed payments, cancellations, plan ended, renewal reminders.' },
  { kind: 'account', label: 'Account', hint: 'Welcome, data export, account deleted, terms accepted, unsubscribed, admin invites, set-password emails, admin messages.' },
  { kind: 'sessions', label: 'Sessions', hint: 'Session scheduled, rescheduled or cancelled, and AI session report ready.' },
  { kind: 'alerts', label: 'Admin alerts', hint: 'Alerts sent to STAAD admins (recipients are set below).' },
  { kind: 'marketing', label: 'Marketing', hint: 'Product update broadcasts.' },
  { kind: 'system', label: 'System', hint: 'System notices.' },
];

const AREAS: { area: string; label: string; hint: string }[] = [
  { area: 'billing', label: 'Billing alerts', hint: 'Plan requests waiting for approval, payments, cancellations, plans ended.' },
  { area: 'support', label: 'Support alerts', hint: 'New therapists, account deleted and other support events.' },
  { area: 'safety', label: 'Safety alerts', hint: 'AI safety flags raised during sessions.' },
  { area: 'system', label: 'System alerts', hint: 'Failed scheduled jobs.' },
];

const SOURCE: Record<Source, { label: string; tone: Tone }> = {
  admin: { label: 'Set here', tone: 'info' },
  env: { label: 'Configured default', tone: 'neutral' },
  inherited: { label: 'Uses default', tone: 'neutral' },
  fallback: { label: 'Built-in default', tone: 'warn' },
  none: { label: 'Not set', tone: 'neutral' },
};

export default function AdminMailPage() {
  const { data, loading, error, reload } = useAdminQuery<MailData>('/api/admin/mail', 'load the mail settings');
  const [form, setForm] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);

  const byKey = useMemo(() => new Map((data?.fields ?? []).map((f) => [f.key, f])), [data]);
  // Keys edited since the last save: a background refresh of the data (shared
  // admin cache) reseeds only the others, so typing is never overwritten.
  const touched = useRef(new Set<string>());
  const edit = (key: string, v: string) => {
    touched.current.add(key);
    setForm((x) => ({ ...x, [key]: v }));
  };
  useEffect(() => {
    if (!data) return;
    setForm((prev) => {
      const next = { ...prev };
      for (const f of data.fields) if (!touched.current.has(f.key)) next[f.key] = f.value;
      return next;
    });
  }, [data]);

  const dirty = (data?.fields ?? []).filter((f) => (form[f.key] ?? '').trim() !== f.value);

  const save = async () => {
    const body = Object.fromEntries(dirty.map((f) => [f.key, (form[f.key] ?? '').trim()]));
    setSaving(true);
    try {
      await adminFetch('/api/admin/mail', { method: 'PATCH', json: body, action: 'save the mail settings' });
      toast('Mail settings saved.');
      touched.current.clear();
      reload();
    } catch (e) {
      toast(caughtErrorMessage(e, 'save the mail settings'), 'error');
    } finally {
      setSaving(false);
    }
  };

  // Tests the address typed in the box (saved or not). An empty box that
  // inherits the default tests the default box; otherwise the server uses
  // the address in use now.
  const test = async (kind: string) => {
    const own = (form[`mail.from.${kind}`] ?? '').trim();
    const inherits = byKey.get(`mail.from.${kind}`)?.source === 'inherited';
    const typed = own || (inherits ? (form['mail.from.default'] ?? '').trim() : '');
    setTesting(kind);
    try {
      const r = await adminFetch<{ to: string }>('/api/admin/mail/test', { method: 'POST', json: { kind, ...(typed ? { from: typed } : {}) }, action: 'send the test email' });
      toast(`Test email sent to ${r.to}. Check that inbox (and spam).`);
    } catch (e) {
      toast(caughtErrorMessage(e, 'send the test email'), 'error');
    } finally {
      setTesting(null);
    }
  };

  const row = (key: string, label: string, hint: string, extra?: ReactNode) => {
    const f = byKey.get(key);
    if (!f) return null;
    const current = form[key] ?? '';
    const changed = current.trim() !== f.value;
    // Show the active default in sender fields so the admin can see the actual
    // From identity. The saved override remains empty until the admin edits it.
    const visibleValue = f.type === 'from' && !current.trim() ? f.effective : current;
    // Render effective alert recipients as chips too, rather than hiding them
    // in a placeholder. The first edit starts from this full active list.
    const visibleList = f.type === 'list' && !current.trim() ? f.effective : current;
    return (
      <div key={key} className="rounded-2xl border p-4 sm:p-5" style={{ borderColor: 'var(--glass-border)', background: 'var(--glass-bg)' }}>
        <div className="mb-2.5 flex flex-wrap items-center gap-2">
          <label htmlFor={key} className="text-sm font-bold" style={{ color: 'var(--ink)' }}>{label}</label>
          <Badge tone={SOURCE[f.source].tone}>{SOURCE[f.source].label}</Badge>
          {changed && <Badge tone="warn">Unsaved</Badge>}
        </div>
        {f.type === 'list' ? (
          <div className="flex flex-wrap items-start gap-2">
            <AddressListInput
              id={key}
              value={visibleList}
              placeholder={f.envValue || f.effective || 'Not set'}
              onChange={(v) => edit(key, v)}
            />
            {(form[key] ?? '') !== '' && (
              <Btn variant="ghost" size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => edit(key, '')} title="Remove all so the configured default is used">
                Use default
              </Btn>
            )}
          </div>
        ) : (
        <div className="flex gap-2">
          <Input
            id={key}
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder={f.envValue || f.effective || 'Not set'}
            value={visibleValue}
            onChange={(e) => edit(key, e.target.value)}
          />
          {(form[key] ?? '') !== '' && (
            <Btn variant="ghost" size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => edit(key, '')} title="Clear this field so the configured default is used">
              Use default
            </Btn>
          )}
          {extra}
        </div>
        )}
        <p className="mt-2 text-xs leading-relaxed" style={{ color: 'var(--ink-muted)' }}>
          {hint}{hint ? ' ' : ''}In use: <strong style={{ color: 'var(--ink)' }}>{f.effective || (f.key.startsWith('mail.replyTo.') ? 'Replies go to sender' : 'Nobody')}</strong>
        </p>
        <details className="mt-2 text-[11px]" style={{ color: 'var(--ink-muted)' }}>
          <summary className="w-fit cursor-pointer select-none font-semibold">Configuration details</summary>
          <p className="mt-1.5">Environment key: <code>{f.env}</code>{f.envValue ? ` · Configured value: ${f.envValue}` : ' · No configured value'}{f.updatedAt ? ` · Changed ${fmtDateTime(f.updatedAt)}${f.updatedBy ? ` by ${f.updatedBy}` : ''}` : ''}</p>
        </details>
      </div>
    );
  };

  return (
    <AdminPage
      title="Mail center"
      description="Manage delivery, sender identities, alert routing and reply addresses from one place."
      permission="settings"
      actions={
        <Btn icon={<Save className="h-4 w-4" />} onClick={save} loading={saving} disabled={!dirty.length || data?.canEdit === false} title={data?.canEdit === false ? 'Only a super admin can change mail addresses' : undefined}>
          {dirty.length ? `Save ${dirty.length} change${dirty.length === 1 ? '' : 's'}` : 'Saved'}
        </Btn>
      }
    >
      {error && <ErrorBanner message={error} onRetry={reload} />}
      {loading && !data ? (
        <div className="flex justify-center py-20"><Spinner /></div>
      ) : data ? (
        <>
          <Card className="overflow-hidden p-0">
            <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
              <div className="flex items-start gap-4">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl" style={{ background: data.smtp.configured ? 'var(--ok-soft)' : 'var(--red-soft)', color: data.smtp.configured ? 'var(--ok)' : 'var(--red)' }}>
                  {data.smtp.configured ? <Server className="h-5 w-5" /> : <AlertTriangle className="h-5 w-5" />}
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="font-heading text-lg" style={{ color: 'var(--ink)' }}>SMTP delivery</h2>
                    <Badge tone={data.smtp.configured ? 'good' : 'bad'}>{data.smtp.configured ? 'Ready to send' : 'Needs configuration'}</Badge>
                  </div>
                  <p className="mt-1 text-sm" style={{ color: 'var(--ink-muted)' }}>
                    {data.smtp.user ? <>Authenticated as <strong style={{ color: 'var(--ink)' }}>{data.smtp.user}</strong>. Sender addresses must be this mailbox or an approved Zoho alias.</> : 'Configure SMTP credentials on the server before sending email.'}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-semibold" style={{ background: 'var(--glass-bg)', color: 'var(--ink-muted)' }}>
                <ShieldCheck className="h-4 w-4" /> Settings sync across servers in about a minute
              </div>
            </div>
          </Card>

          <nav aria-label="Mail settings" className="flex w-full gap-2 overflow-x-auto pb-1">
            {[
              { href: '#senders', label: 'Senders', icon: <Send className="h-3.5 w-3.5" /> },
              { href: '#alerts', label: 'Alert routing', icon: <Users className="h-3.5 w-3.5" /> },
              { href: '#replies', label: 'Reply addresses', icon: <AtSign className="h-3.5 w-3.5" /> },
            ].map((item) => <a key={item.href} href={item.href} className="inline-flex shrink-0 items-center gap-2 rounded-full border px-4 py-2 text-xs font-bold transition-colors hover:opacity-80" style={{ borderColor: 'var(--glass-border)', color: 'var(--ink-muted)', background: 'var(--glass-bg)' }}>{item.icon}{item.label}</a>)}
          </nav>

          <div id="senders" className="scroll-mt-6">
            <Section title="Sender identities" description="Choose the From address for each email category. Empty categories inherit the default sender." >
              <div className="grid gap-3 xl:grid-cols-2">
                {row('mail.from.default', 'Default sender', 'Used when a category does not have its own sender.')}
                {KINDS.map((k) => row(`mail.from.${k.kind}`, k.label, k.hint, (
                  <Btn variant="ghost" size="sm" icon={<Send className="h-3.5 w-3.5" />} loading={testing === k.kind} disabled={!data.smtp.configured || !!testing} onClick={() => test(k.kind)} title={data.you ? `Send a test email to ${data.you}` : 'Send a test email to yourself'}>
                    Send test
                  </Btn>
                )))}
              </div>
              <p className="mt-3 flex items-center gap-1.5 text-xs" style={{ color: 'var(--ink-muted)' }}><CircleHelp className="h-3.5 w-3.5" /> Test emails go to your signed-in address{data.you ? ` (${data.you})` : ''}.</p>
            </Section>
          </div>

          <div id="alerts" className="scroll-mt-6">
            <Section title="Alert routing" description="Everyone in All alerts receives every alert. Category recipients are added for matching alerts. Add addresses with Enter or Add, or paste a comma-separated list; up to 20 per list. If All alerts is empty, the support email is used as the default." >
              <div className="grid gap-3 xl:grid-cols-2">
                {row('alerts.emails', 'All alerts', `General recipient list. Falls back to ${data.supportEmail}.`)}
                {AREAS.map((a) => row(`alerts.emails.${a.area}`, a.label, a.hint))}
              </div>
            </Section>
          </div>

          <div id="replies" className="scroll-mt-6">
            <Section title="Reply addresses" description="Set an optional reply address by email category. When empty, replies go to the sender; support tickets already reply directly to the requester." >
              <div className="grid gap-3 xl:grid-cols-2">
                {KINDS.map((k) => row(`mail.replyTo.${k.kind}`, k.label, ''))}
              </div>
            </Section>
          </div>
        </>
      ) : !loading ? (
        <EmptyState title="Nothing to show" />
      ) : null}
    </AdminPage>
  );
}

const EMAIL_RE = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/;
const splitList = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);

/**
 * Several email addresses as removable chips plus a box to add one more
 * (Enter, comma or the Add button; pasting a comma-separated list adds them
 * all). The value stays the comma-separated text the server stores.
 */
function AddressListInput({ id, value, placeholder, onChange }: { id: string; value: string; placeholder: string; onChange: (v: string) => void }) {
  const [draft, setDraft] = useState('');
  const [bad, setBad] = useState('');
  const list = splitList(value);

  const add = (text: string) => {
    const parts = splitList(text.replace(/[;\s]+/g, ','));
    if (!parts.length) return;
    const invalid = parts.find((p) => !EMAIL_RE.test(p));
    if (invalid) {
      setBad(`"${invalid}" is not a valid email address.`);
      return;
    }
    const next = [...list];
    for (const p of parts) if (!next.some((x) => x.toLowerCase() === p.toLowerCase())) next.push(p);
    if (next.length > 20) {
      setBad('Use at most 20 addresses.');
      return;
    }
    onChange(next.join(', '));
    setDraft('');
    setBad('');
  };

  return (
    <div className="min-w-0 flex-1 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[11px] font-bold uppercase tracking-wide" style={{ color: 'var(--ink-muted)' }}>Recipients</span>
        <span className="rounded-full px-2 py-0.5 text-[10px] font-bold tabular-nums" style={{ background: list.length ? 'var(--sage-light)' : 'var(--glass-bg)', color: list.length ? 'var(--sage)' : 'var(--ink-muted)' }}>
          {list.length} / 20 added
        </span>
      </div>
      {list.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {list.map((a) => (
            <span key={a} className="inline-flex items-center gap-1 rounded-full py-1 pl-3 pr-1 text-xs font-semibold" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)', color: 'var(--ink)' }}>
              {a}
              <button
                type="button"
                className="rounded-full p-0.5 hover:opacity-70"
                aria-label={`Remove ${a}`}
                onClick={() => onChange(list.filter((x) => x !== a).join(', '))}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <Input
          id={id}
          type="email"
          autoComplete="off"
          spellCheck={false}
          placeholder={list.length ? 'Add another recipient email' : placeholder || 'Add recipient emails'}
          aria-describedby={`${id}-recipients-help`}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setBad('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
              e.preventDefault();
              add(draft);
            } else if (e.key === 'Backspace' && !draft && list.length) {
              onChange(list.slice(0, -1).join(', '));
            }
          }}
          onPaste={(e) => {
            const text = e.clipboardData.getData('text');
            if (/[,;\s]/.test(text.trim())) {
              e.preventDefault();
              add(text);
            }
          }}
          onBlur={() => draft.trim() && add(draft)}
        />
        <Btn variant="ghost" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => add(draft)} disabled={!draft.trim()}>
          Add recipient
        </Btn>
      </div>
      <p id={`${id}-recipients-help`} className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
        Press Enter or use commas between addresses. You can paste a comma-separated list.
      </p>
      {bad && <p className="text-xs" style={{ color: '#dc2626' }}>{bad}</p>}
    </div>
  );
}
