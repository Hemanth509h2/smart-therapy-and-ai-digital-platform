'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ChevronDown, Megaphone, Search, Send, Stethoscope, TriangleAlert, UserRoundCheck, UsersRound, X } from 'lucide-react';
import { AdminPage, Badge, Btn, CARD, cx, Field, Input, Modal, Textarea } from '@/components/admin/kit';
import { adminFetch, num } from '@/lib/adminApi';
import { caughtErrorMessage } from '@/lib/apiError';
import { toast } from '@/components/practice/ui';
import { BannerCard } from '@/components/admin/BannerEditor';
import { useSupportEmail } from '@/components/SupportContactProvider';

type Kind = 'announcement' | 'alert';
type Audience = 'everyone' | 'selected';
type User = { id: string; email: string; name: string | null };
const MAX_SELECTED = 500;

export default function AdminMessagesPage() {
  const [open, setOpen] = useState<Kind | null>(null);

  return (
    <AdminPage title="Messages" description="Email the people who use STAAD, or show a banner on the website." permission="support">
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <KindCard
          icon={<Megaphone className="h-5 w-5" />}
          title="Email announcement"
          body="Product news and updates. Goes only to users who opted in to product updates, with an unsubscribe link."
          action="Write announcement"
          onClick={() => setOpen('announcement')}
        />
        <KindCard
          tone="warn"
          icon={<TriangleAlert className="h-5 w-5" />}
          title="System alert"
          body="Outages, maintenance, security or policy changes. Goes to all users, or only the users you pick, whether or not they opted in, so use it only for service notices."
          action="Write system alert"
          onClick={() => setOpen('alert')}
        />
        <BannerCard />
      </div>
      <ComposeModal kind="announcement" open={open === 'announcement'} onClose={() => setOpen(null)} />
      <ComposeModal kind="alert" open={open === 'alert'} onClose={() => setOpen(null)} />
    </AdminPage>
  );
}

function KindCard({ icon, title, body, action, onClick, tone }: { icon: React.ReactNode; title: string; body: string; action: string; onClick: () => void; tone?: 'warn' }) {
  const iconStyle = tone === 'warn' ? { background: 'rgba(217,119,6,0.14)', color: '#b45309' } : { background: 'var(--sage-light)', color: 'var(--sage)' };
  return (
    <div className={cx(CARD, 'flex flex-col gap-3 p-6')}>
      <div className="flex h-11 w-11 items-center justify-center rounded-full" style={iconStyle}>{icon}</div>
      <p className="font-heading text-lg" style={{ color: 'var(--ink)' }}>{title}</p>
      <p className="flex-1 text-sm" style={{ color: 'var(--ink-muted)' }}>{body}</p>
      <div>
        <Btn variant={tone === 'warn' ? 'ghost' : 'primary'} icon={tone === 'warn' ? <TriangleAlert className="h-4 w-4" /> : <Megaphone className="h-4 w-4" />} onClick={onClick}>
          {action}
        </Btn>
      </div>
    </div>
  );
}

// ─── Compose dialog (announcement and system alert) ──────────────────────────

const AUDIENCES: { value: Audience; label: string; icon: React.ReactNode }[] = [
  { value: 'everyone', label: 'All users', icon: <UsersRound className="h-4 w-4" /> },
  { value: 'selected', label: 'Specific users', icon: <UserRoundCheck className="h-4 w-4" /> },
];

const COPY = {
  announcement: {
    title: 'Email announcement',
    description: 'Product news for users who opted in to updates.',
    endpoint: '/api/admin/messages/broadcast',
    footer: 'You are receiving this because you opted in to STAAD product updates. Unsubscribe or turn off Marketing emails in Profile.',
    subjectPlaceholder: 'e.g. New: session summaries in your dashboard',
    bodyPlaceholder: 'Write the update. Leave a blank line between paragraphs.',
    noun: 'announcement',
  },
  alert: {
    title: 'System alert',
    description: 'A service notice for all users, or only the users you choose.',
    endpoint: '/api/admin/messages/system-alert',
    footer: "This is a service notice about STAAD. It isn't marketing, so it goes to every account it affects.",
    subjectPlaceholder: 'e.g. Scheduled maintenance on Sunday, 2–3 AM IST',
    bodyPlaceholder: 'Say what is happening, when, what people need to do (if anything), and where to get help.',
    noun: 'system alert',
  },
} as const;

// Starting points for common alerts; [brackets] mark what to fill in.
const ALERT_TEMPLATES: { label: string; subject: string; body: string }[] = [
  {
    label: 'Maintenance',
    subject: 'Scheduled maintenance on [day, date], [start]–[end] IST',
    body:
      "We're upgrading STAAD on [day, date], from [start] to [end] IST.\n\n" +
      "During this time you won't be able to sign in, join sessions or open your dashboard. Please move any sessions booked in that window.\n\n" +
      'Your data, notes and bookings are not affected, and everything will work normally afterwards.\n\n' +
      'Questions? Reply to this email or write to {{SUPPORT_EMAIL}}.',
  },
  {
    label: 'Service problem',
    subject: "We're fixing a problem with [feature]",
    body:
      'Since [time] IST, [feature] has not been working for some people. Our team is working on a fix.\n\n' +
      'In the meantime, [what people can do instead].\n\n' +
      "We'll email you again as soon as it's resolved. Sorry for the trouble.",
  },
  {
    label: 'Resolved',
    subject: 'Resolved: [feature] is working again',
    body:
      'The problem with [feature] that started at [time] IST is fixed, and everything is working normally again.\n\n' +
      'If you still see a problem, sign out and back in, or write to {{SUPPORT_EMAIL}}.',
  },
];

// Placeholders the templates use; sending is blocked until they are replaced.
const TEMPLATE_GAPS = [...new Set(ALERT_TEMPLATES.flatMap((t) => (t.subject + t.body).match(/\[[^\]]+\]/g) ?? []))];

const users = (n: number) => `${num(n)} ${n === 1 ? 'user' : 'users'}`;

function ComposeModal({ kind, open, onClose }: { kind: Kind; open: boolean; onClose: () => void }) {
  const supportEmail = useSupportEmail();
  const copy = COPY[kind];
  const [audience, setAudience] = useState<Audience | null>(null);
  const [picked, setPicked] = useState<User[]>([]);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  // Announcement: opted-in users. Alert: all users. null while counting.
  const [total, setTotal] = useState<number | null>(null);
  const [countFailed, setCountFailed] = useState(false);
  const [countRun, setCountRun] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);

  // Count the recipients each time the dialog opens (and on Retry), so the numbers are current.
  useEffect(() => {
    if (!open) return;
    setConfirming(false);
    setTotal(null);
    setCountFailed(false);
    let live = true;
    adminFetch<{ recipients?: number; counts?: { everyone?: number } }>(copy.endpoint, { method: 'POST', json: { dryRun: true }, action: 'count the recipients' })
      .then((res) => {
        if (!live) return;
        const n = kind === 'alert' ? res.counts?.everyone : res.recipients;
        if (typeof n !== 'number') throw new Error('The server is missing the latest update. Deploy the latest backend and try again.');
        setTotal(n);
      })
      .catch((e) => {
        if (!live) return;
        setCountFailed(true);
        toast(caughtErrorMessage(e, 'count the recipients'), 'error');
      });
    return () => {
      live = false;
    };
  }, [open, kind, copy.endpoint, countRun]);

  const recipients = kind === 'alert' && audience === 'selected' ? picked.length : kind === 'alert' && !audience ? null : total;

  // What still stops sending, shown next to the button.
  const missing =
    kind === 'alert' && !audience ? 'Choose who gets it'
    : audience === 'selected' && !picked.length ? 'Pick at least one user'
    : recipients == null ? (countFailed ? "Recipients couldn't be counted" : 'Counting recipients…')
    : recipients === 0 ? 'No one to send to'
    : !subject.trim() ? 'Add a subject'
    : !body.trim() ? 'Write a message'
    : TEMPLATE_GAPS.some((g) => (subject + body).includes(g)) ? 'Replace the parts in [brackets] first'
    : null;

  const close = () => {
    if (!sending) onClose();
  };

  const send = async () => {
    setSending(true);
    try {
      const res = await adminFetch<{ ok: boolean; sent: number; queued?: boolean; recipients: number; failures: string[] }>(copy.endpoint, {
        method: 'POST',
        json: kind === 'alert' ? { audience, subject, body, ...(audience === 'selected' ? { userIds: picked.map((p) => p.id) } : {}) } : { subject, body },
        action: `send the ${copy.noun}`,
      });
      if (res.ok) {
        const what = kind === 'alert' ? 'System alert' : 'Announcement';
        // Queued: the server sends them over the next few minutes, more urgent mail first.
        toast(res.queued ? `${what} is being emailed to ${users(res.sent)}.` : `${what} emailed to ${users(res.sent)}.`);
        setSubject('');
        setBody('');
        setAudience(null);
        setPicked([]);
        onClose();
      } else {
        toast(`Sent to ${num(res.sent)} of ${num(res.recipients)}. Some emails failed: ${res.failures.join('; ')}`, 'warning');
        setConfirming(false);
      }
    } catch (e) {
      toast(caughtErrorMessage(e, `send the ${copy.noun}`), 'error');
      setConfirming(false);
    } finally {
      setSending(false);
    }
  };

  const audienceLabel =
    kind === 'announcement' ? 'opted-in users' : audience === 'selected' ? (picked.length === 1 ? 'user you picked' : 'users you picked') : 'users';
  const toLine =
    kind === 'announcement'
      ? `Users who opted in${total != null ? ` (${num(total)})` : ''}`
      : audience == null
        ? 'Choose who gets it'
        : audience === 'selected'
          ? picked.length === 1
            ? picked[0].name || picked[0].email
            : `${users(picked.length)} you picked`
          : `All users${total != null ? ` (${num(total)})` : ''}`;

  const totalText = total != null ? users(total) : countFailed ? "Couldn't count" : 'Counting…';
  const retry = countFailed && (
    <button type="button" onClick={() => setCountRun((n) => n + 1)} className="text-xs font-semibold underline" style={{ color: 'var(--sage)' }}>
      Retry
    </button>
  );

  return (
    <Modal
      open={open}
      onClose={close}
      wide
      title={
        <span className="flex items-center gap-2">
          {copy.title}
          {kind === 'alert' && <Badge tone="warn">Service notice</Badge>}
        </span>
      }
      description={copy.description}
      footer={
        confirming ? (
          <>
            <Btn variant="ghost" icon={<ArrowLeft className="h-4 w-4" />} onClick={() => setConfirming(false)} disabled={sending}>Back to editing</Btn>
            <Btn variant={kind === 'alert' ? 'danger' : 'primary'} icon={<Send className="h-4 w-4" />} onClick={send} loading={sending}>
              Send now to {users(recipients ?? 0)}
            </Btn>
          </>
        ) : (
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            {missing && <span className="mr-auto text-xs" style={{ color: 'var(--ink-muted)' }}>{missing}</span>}
            <Btn variant="ghost" onClick={close}>Cancel</Btn>
            <Btn icon={<Send className="h-4 w-4" />} onClick={() => setConfirming(true)} disabled={!!missing}>
              Review and send
            </Btn>
          </div>
        )
      }
    >
      {confirming && (
        <div
          role="alert"
          className="mb-4 flex items-start gap-3 rounded-xl px-4 py-3 text-sm"
          style={kind === 'alert' ? { background: 'rgba(217,119,6,0.12)', border: '1px solid rgba(217,119,6,0.3)', color: 'var(--ink)' } : { background: 'var(--sage-light)', border: '1px solid var(--glass-border)', color: 'var(--ink)' }}
        >
          <Send className="mt-0.5 h-4 w-4 shrink-0" style={{ color: kind === 'alert' ? '#b45309' : 'var(--sage)' }} />
          <span>
            This emails <strong>{num(recipients)}</strong> {audienceLabel} right away, one email each. Sent emails can't be recalled, so check the preview once more.
          </span>
        </div>
      )}

      <div className="grid gap-5 pt-1 md:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)]">
        {/* ── Compose ── */}
        <div className="space-y-4">
          {kind === 'alert' ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold" style={{ color: 'var(--ink-muted)' }}>Who gets it</p>
                {retry}
              </div>
              <div role="radiogroup" aria-label="Who gets it" className="grid grid-cols-2 gap-2">
                {AUDIENCES.map((a) => {
                  const selected = audience === a.value;
                  return (
                    <button
                      key={a.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={confirming}
                      onClick={() => setAudience(a.value)}
                      className="flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors disabled:opacity-60"
                      style={{
                        background: selected ? 'var(--sage-light)' : 'var(--glass-bg)',
                        border: `1.5px solid ${selected ? 'var(--sage)' : 'var(--glass-border)'}`,
                        color: 'var(--ink)',
                      }}
                    >
                      <span
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
                        style={{ background: selected ? 'var(--sage)' : 'var(--glass-bg)', color: selected ? 'var(--on-sage, #fff)' : 'var(--ink-muted)', border: selected ? undefined : '1px solid var(--glass-border)' }}
                      >
                        {a.icon}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold">{a.label}</span>
                        <span className="block truncate text-xs" style={{ color: 'var(--ink-muted)' }}>
                          {a.value === 'everyone' ? totalText : picked.length ? `${users(picked.length)} picked` : 'Pick from the list'}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
              {audience === 'selected' && <UserPicker picked={picked} onChange={setPicked} disabled={confirming} />}
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3 rounded-xl px-3 py-2.5" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
              <span className="flex items-center gap-2 text-sm" style={{ color: 'var(--ink)' }}>
                <Stethoscope className="h-4 w-4" style={{ color: 'var(--sage)' }} />
                Users who opted in
              </span>
              <span className="flex items-center gap-2 text-sm font-semibold" style={{ color: 'var(--ink)' }}>
                {totalText}
                {retry}
              </span>
            </div>
          )}

          {kind === 'alert' && !subject && !body && !confirming && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold" style={{ color: 'var(--ink-muted)' }}>Start from:</span>
              {ALERT_TEMPLATES.map((t) => (
                <button
                  key={t.label}
                  type="button"
                  onClick={() => {
                    setSubject(t.subject);
                    setBody(t.body.replaceAll('{{SUPPORT_EMAIL}}', supportEmail));
                  }}
                  className="rounded-full px-2.5 py-1 text-xs font-semibold transition-colors hover:bg-[var(--sage-light)]"
                  style={{ border: '1px solid var(--glass-border)', color: 'var(--ink)' }}
                >
                  {t.label}
                </button>
              ))}
            </div>
          )}

          <div className="space-y-1">
            <div className="flex items-baseline justify-between">
              <label htmlFor={`${kind}-subject`} className="text-sm font-semibold" style={{ color: 'var(--ink-muted)' }}>Subject</label>
              <span className="text-xs tabular-nums" style={{ color: subject.length > 180 ? '#b45309' : 'var(--ink-muted)' }}>{subject.length}/200</span>
            </div>
            {/* autoFocus: the dialog opens with the cursor here, not on an audience card (which then looked selected). */}
            <Input id={`${kind}-subject`} autoFocus value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={200} placeholder={copy.subjectPlaceholder} disabled={confirming} />
          </div>
          <Field label="Message" hint={TEMPLATE_GAPS.some((g) => (subject + body).includes(g)) ? 'Replace the parts in [brackets] before sending.' : 'Plain text. Leave a blank line between paragraphs.'}>
            <Textarea rows={7} className="resize-y" value={body} onChange={(e) => setBody(e.target.value)} maxLength={20000} placeholder={copy.bodyPlaceholder} disabled={confirming} />
          </Field>

          {total === 0 && audience !== 'selected' && (
            <p className="text-sm" style={{ color: '#b45309' }}>
              {kind === 'announcement' ? 'No one has opted in to product updates yet, so there is no one to send to.' : 'There are no active users to send to.'}
            </p>
          )}
        </div>

        {/* ── Preview: stays in view while the form scrolls ── */}
        <div className="space-y-1.5 self-start md:sticky md:top-0">
          <p className="text-sm font-semibold" style={{ color: 'var(--ink-muted)' }}>Preview</p>
          <EmailPreview subject={subject} body={body} footer={copy.footer} branded={kind === 'alert'} to={toLine} />
          <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>Each user gets their own copy; no one sees the other recipients.</p>
        </div>
      </div>
    </Modal>
  );
}

/** Roughly how the email looks in an inbox (the server renders the real one). */
function EmailPreview({ subject, body, footer, branded, to }: { subject: string; body: string; footer: string; branded: boolean; to: string }) {
  const paragraphs = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const muted = '#5b4632';
  return (
    <div className="overflow-hidden rounded-xl" style={{ background: '#f6f0e3', border: '1px solid var(--glass-border)' }}>
      <div className="space-y-0.5 px-4 py-2.5 text-xs" style={{ background: '#ffffff', borderBottom: '1px solid #e4d9c4', color: muted }}>
        <div className="truncate"><span className="font-semibold">From:</span> STAAD</div>
        <div className="truncate"><span className="font-semibold">To:</span> {to}</div>
        <div className="truncate"><span className="font-semibold">Subject:</span> <span style={{ color: subject.trim() ? '#2C1F0E' : muted, fontStyle: subject.trim() ? undefined : 'italic' }}>{subject.trim() || 'Your subject'}</span></div>
      </div>
      <div className="p-3">
        <div className="rounded-lg" style={{ background: '#ffffff', border: '1px solid #e4d9c4' }}>
          {branded && <div className="px-4 pt-3 text-[11px] font-bold tracking-[3px]" style={{ color: '#8B6340' }}>STAAD</div>}
          <div className="max-h-[38vh] overflow-y-auto px-4 py-2 text-[13px] leading-relaxed" style={{ color: '#2C1F0E' }}>
            {paragraphs.length ? (
              paragraphs.map((p, i) => <p key={i} className="mb-2.5 whitespace-pre-line break-words">{p}</p>)
            ) : (
              <p className="mb-2.5 italic" style={{ color: muted }}>Your message appears here.</p>
            )}
            {branded && <p className="mb-1">— Team STAAD</p>}
          </div>
          <div className="px-4 py-2.5 text-[11px] leading-snug" style={{ borderTop: '1px solid #e4d9c4', color: muted }}>{footer}</div>
        </div>
      </div>
    </div>
  );
}

// ─── User picker (system alert → Specific users) ─────────────────────────────

/** A dropdown listing every user with a checkbox, a filter box and select all / clear. */
function UserPicker({ picked, onChange, disabled }: { picked: User[]; onChange: (p: User[]) => void; disabled: boolean }) {
  const [open, setOpen] = useState(true);
  const [all, setAll] = useState<User[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [run, setRun] = useState(0);
  const [filter, setFilter] = useState('');

  // Load the whole list once (the filter runs in the browser).
  useEffect(() => {
    let live = true;
    setFailed(false);
    adminFetch<{ people: User[] }>('/api/admin/messages/recipients', { action: 'load the user list' })
      .then((res) => live && setAll(res.people))
      .catch((e) => {
        if (!live) return;
        setFailed(true);
        toast(caughtErrorMessage(e, 'load the user list'), 'error');
      });
    return () => {
      live = false;
    };
  }, [run]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const pickedIds = useMemo(() => new Set(picked.map((p) => p.id)), [picked]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (all ?? []).filter((u) => !q || u.email.toLowerCase().includes(q) || (u.name ?? '').toLowerCase().includes(q));
  }, [all, filter]);
  const allShownPicked = shown.length > 0 && shown.every((u) => pickedIds.has(u.id));

  const toggle = (u: User) => {
    if (pickedIds.has(u.id)) onChange(picked.filter((p) => p.id !== u.id));
    else if (picked.length < MAX_SELECTED) onChange([...picked, u]);
  };
  const toggleShown = () => {
    if (allShownPicked) {
      const hide = new Set(shown.map((u) => u.id));
      onChange(picked.filter((p) => !hide.has(p.id)));
    } else {
      const add = shown.filter((u) => !pickedIds.has(u.id));
      onChange([...picked, ...add].slice(0, MAX_SELECTED));
    }
  };

  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        disabled={disabled}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-left text-sm disabled:opacity-60"
        style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)', color: 'var(--ink)' }}
      >
        <span className={picked.length ? 'font-semibold' : ''} style={picked.length ? undefined : { color: 'var(--ink-muted)' }}>
          {picked.length ? `${users(picked.length)} selected` : 'Select users'}
        </span>
        <ChevronDown className={cx('h-4 w-4 transition-transform', open && 'rotate-180')} style={{ color: 'var(--ink-muted)' }} />
      </button>

      {open && (
        <div className="overflow-hidden rounded-xl" style={{ background: 'var(--glass-strong, var(--glass-bg))', border: '1px solid var(--glass-border)' }}>
          <div className="relative p-2" style={{ borderBottom: '1px solid var(--glass-border)' }}>
            <Search className="pointer-events-none absolute left-5 top-1/2 h-4 w-4 -translate-y-1/2" style={{ color: 'var(--ink-muted)' }} />
            <Input aria-label="Filter users" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by name or email" style={{ paddingLeft: 34 }} />
          </div>

          {all == null ? (
            <p className="flex items-center gap-2 px-3 py-3 text-sm" style={{ color: 'var(--ink-muted)' }}>
              {failed ? (
                <>
                  Couldn't load the users.
                  <button type="button" onClick={() => setRun((n) => n + 1)} className="font-semibold underline" style={{ color: 'var(--sage)' }}>Retry</button>
                </>
              ) : (
                'Loading users…'
              )}
            </p>
          ) : (
            <>
              <div className="flex items-center justify-between px-3 py-2 text-xs" style={{ borderBottom: '1px solid var(--glass-border)', color: 'var(--ink-muted)' }}>
                <label className="flex cursor-pointer items-center gap-2 font-semibold" style={{ color: 'var(--ink)' }}>
                  <input type="checkbox" checked={allShownPicked} onChange={toggleShown} disabled={!shown.length} style={{ accentColor: 'var(--sage)', width: 15, height: 15 }} />
                  {filter.trim() ? `Select all ${num(shown.length)} matching` : `Select all ${num(shown.length)}`}
                </label>
                {picked.length > 0 && (
                  <button type="button" onClick={() => onChange([])} className="font-semibold underline">Clear</button>
                )}
              </div>
              <ul className="max-h-56 overflow-y-auto" aria-label="Users">
                {shown.length ? (
                  shown.map((u) => {
                    const checked = pickedIds.has(u.id);
                    return (
                      <li key={u.id}>
                        <label
                          className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm transition-colors hover:bg-[var(--sage-light)]"
                          style={{ color: 'var(--ink)', background: checked ? 'var(--sage-light)' : undefined }}
                        >
                          <input type="checkbox" checked={checked} onChange={() => toggle(u)} style={{ accentColor: 'var(--sage)', width: 15, height: 15 }} />
                          <span className="min-w-0">
                            <span className="block truncate font-semibold">{u.name || u.email}</span>
                            {u.name && <span className="block truncate text-xs" style={{ color: 'var(--ink-muted)' }}>{u.email}</span>}
                          </span>
                        </label>
                      </li>
                    );
                  })
                ) : (
                  <li className="px-3 py-3 text-sm" style={{ color: 'var(--ink-muted)' }}>
                    {all.length ? `No user matches “${filter.trim()}”.` : 'There are no active users yet.'}
                  </li>
                )}
              </ul>
              <div className="flex justify-end p-2" style={{ borderTop: '1px solid var(--glass-border)' }}>
                <Btn size="sm" onClick={() => setOpen(false)}>Done</Btn>
              </div>
            </>
          )}
        </div>
      )}

      {!open && picked.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {picked.slice(0, 12).map((u) => (
            <span
              key={u.id}
              className="inline-flex max-w-full items-center gap-1 rounded-full py-1 pl-3 pr-1.5 text-xs font-semibold"
              style={{ background: 'var(--sage-light)', color: 'var(--ink)', border: '1px solid var(--glass-border)' }}
            >
              <span className="truncate">{u.name || u.email}</span>
              <button
                type="button"
                aria-label={`Remove ${u.name || u.email}`}
                onClick={() => onChange(picked.filter((p) => p.id !== u.id))}
                disabled={disabled}
                className="rounded-full p-0.5 disabled:opacity-50"
                style={{ color: 'var(--ink-muted)' }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          ))}
          {picked.length > 12 && (
            <button type="button" onClick={() => setOpen(true)} disabled={disabled} className="px-1.5 text-xs font-semibold underline" style={{ color: 'var(--ink-muted)' }}>
              +{num(picked.length - 12)} more
            </button>
          )}
        </div>
      )}
      {picked.length >= MAX_SELECTED && <p className="text-xs" style={{ color: '#b45309' }}>You can pick up to {MAX_SELECTED} users. For more, send to all users.</p>}
    </div>
  );
}
