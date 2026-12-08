'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Plus, RotateCcw, Save, Send, X } from 'lucide-react';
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
  env: { label: 'From .env', tone: 'neutral' },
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
    const changed = (form[key] ?? '').trim() !== f.value;
    return (
      <div key={key} className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={key} className="text-sm font-semibold" style={{ color: 'var(--ink)' }}>{label}</label>
          <Badge tone={SOURCE[f.source].tone}>{SOURCE[f.source].label}</Badge>
          {changed && <Badge tone="warn">Unsaved</Badge>}
        </div>
        {f.type === 'list' ? (
          <div className="flex flex-wrap items-start gap-2">
            <AddressListInput
              id={key}
              value={form[key] ?? ''}
              placeholder={f.envValue ? `${f.envValue} (from .env)` : f.effective ? `${f.effective} (default)` : 'Not set'}
              onChange={(v) => edit(key, v)}
            />
            {(form[key] ?? '') !== '' && (
              <Btn variant="ghost" size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => edit(key, '')} title="Remove all so the .env value is used">
                Use .env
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
            placeholder={f.envValue ? `${f.envValue} (from .env)` : f.effective ? `${f.effective} (default)` : 'Not set'}
            value={form[key] ?? ''}
            onChange={(e) => edit(key, e.target.value)}
          />
          {(form[key] ?? '') !== '' && (
            <Btn variant="ghost" size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => edit(key, '')} title="Clear this field so the .env value is used">
              Use .env
            </Btn>
          )}
          {extra}
        </div>
        )}
        <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
          {hint} In use now: <strong>{f.effective || (f.key.startsWith('mail.replyTo.') ? 'replies go to the sender' : 'nobody')}</strong>. .env: <code>{f.env}</code>{f.envValue ? '' : ' (empty)'}.
          {f.updatedAt ? ` Last changed ${fmtDateTime(f.updatedAt)}${f.updatedBy ? ` by ${f.updatedBy}` : ''}.` : ''}
        </p>
      </div>
    );
  };

  return (
    <AdminPage
      title="Mail"
      description="Sender and recipient addresses for every email the platform sends. Leave a field empty to use the value from the server's .env file."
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
          <Card className="space-y-1 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">Mail server (SMTP)</span>
              <Badge tone={data.smtp.configured ? 'good' : 'bad'}>{data.smtp.configured ? 'Configured' : 'Not configured'}</Badge>
              {data.smtp.user && <span style={{ color: 'var(--ink-muted)' }}>signs in as <strong>{data.smtp.user}</strong></span>}
            </div>
            <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
              Every sender address must be {data.smtp.user ? <strong>{data.smtp.user}</strong> : 'the SMTP mailbox'} or a “Send mail as” alias added to it in Zoho Mail; otherwise those emails are refused.
              Use <strong>Send test</strong> to check an address before relying on it. Changes reach every server within about a minute.
            </p>
          </Card>

          <Section title="Senders (From)" description="Who each kind of email comes from. A kind left empty uses the default sender.">
            <Card className="space-y-5">
              {row('mail.from.default', 'Default sender', 'Used by every kind below that has no sender of its own.')}
              {KINDS.map((k) =>
                row(`mail.from.${k.kind}`, k.label, k.hint, (
                  <Btn variant="ghost" size="sm" icon={<Send className="h-3.5 w-3.5" />} loading={testing === k.kind} disabled={!data.smtp.configured || !!testing} onClick={() => test(k.kind)} title={data.you ? `Send a test email to ${data.you}` : 'Send a test email to yourself'}>
                    Send test
                  </Btn>
                ))
              )}
            </Card>
          </Section>

          <Section title="Admin alert recipients" description="Who receives alerts for STAAD admins. Add as many addresses as you need (up to 20 per list): type one and press Enter or Add. An area left empty uses the general list; an empty general list uses the support email from Settings.">
            <Card className="space-y-5">
              {row('alerts.emails', 'All alerts (general list)', `Falls back to the support email (${data.supportEmail}).`)}
              {AREAS.map((a) => row(`alerts.emails.${a.area}`, a.label, a.hint))}
            </Card>
          </Section>

          <Section title="Reply-To (optional)" description="Where replies go for each kind of email. Empty: replies go to the sender. Support ticket emails already reply to the right person.">
            <Card className="space-y-5">
              {KINDS.map((k) => row(`mail.replyTo.${k.kind}`, k.label, ''))}
            </Card>
          </Section>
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
          placeholder={list.length ? 'Add another address' : placeholder}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setBad('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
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
          Add
        </Btn>
      </div>
      {bad && <p className="text-xs" style={{ color: '#dc2626' }}>{bad}</p>}
    </div>
  );
}
