'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { RotateCcw, Save, Send } from 'lucide-react';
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
  useEffect(() => {
    if (data) setForm(Object.fromEntries(data.fields.map((f) => [f.key, f.value])));
  }, [data]);

  const dirty = (data?.fields ?? []).filter((f) => (form[f.key] ?? '').trim() !== f.value);

  const save = async () => {
    const body = Object.fromEntries(dirty.map((f) => [f.key, (form[f.key] ?? '').trim()]));
    setSaving(true);
    try {
      await adminFetch('/api/admin/mail', { method: 'PATCH', json: body, action: 'save the mail settings' });
      toast('Mail settings saved.');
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
        <div className="flex gap-2">
          <Input
            id={key}
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder={f.envValue ? `${f.envValue} (from .env)` : f.effective ? `${f.effective} (default)` : 'Not set'}
            value={form[key] ?? ''}
            onChange={(e) => setForm((x) => ({ ...x, [key]: e.target.value }))}
          />
          {(form[key] ?? '') !== '' && (
            <Btn variant="ghost" size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => setForm((x) => ({ ...x, [key]: '' }))} title="Clear this field so the .env value is used">
              Use .env
            </Btn>
          )}
          {extra}
        </div>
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
        <Btn icon={<Save className="h-4 w-4" />} onClick={save} loading={saving} disabled={!dirty.length}>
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

          <Section title="Admin alert recipients" description="Who receives alerts for STAAD admins. Separate several addresses with commas. An area left empty uses the general list; an empty general list uses the support email from Settings.">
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
