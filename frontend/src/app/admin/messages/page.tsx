'use client';

import React, { useEffect, useState } from 'react';
import { ArrowLeft, Megaphone, Search, Send, Stethoscope, TriangleAlert, UserRound, UserRoundCheck, UsersRound, X } from 'lucide-react';
import { AdminPage, Badge, Btn, CARD, cx, Field, Input, Modal, Textarea } from '@/components/admin/kit';
import { adminFetch, num } from '@/lib/adminApi';
import { caughtErrorMessage } from '@/lib/apiError';
import { toast } from '@/components/practice/ui';

type Kind = 'announcement' | 'alert';
type Group = 'professionals' | 'clients' | 'everyone';
type Audience = Group | 'selected';
type Person = { id: string; email: string; role: 'THERAPIST' | 'CLIENT'; name: string | null };
const MAX_SELECTED = 500;

export default function AdminMessagesPage() {
  const [open, setOpen] = useState<Kind | null>(null);

  return (
    <AdminPage title="Messages" description="Email the people who use STAAD." permission="support">
      <div className="grid gap-4 md:grid-cols-2">
        <KindCard
          icon={<Megaphone className="h-5 w-5" />}
          title="Email announcement"
          body="Product news and updates. Goes only to professionals who opted in to product updates, with an unsubscribe link. Clients never get these."
          action="Write announcement"
          onClick={() => setOpen('announcement')}
        />
        <KindCard
          tone="warn"
          icon={<TriangleAlert className="h-5 w-5" />}
          title="System alert"
          body="Outages, maintenance, security or policy changes. Goes to every active account you choose, whether or not they opted in, so use it only for service notices."
          action="Write system alert"
          onClick={() => setOpen('alert')}
        />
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

const AUDIENCES: { value: Audience; label: string; hint: string; icon: React.ReactNode }[] = [
  { value: 'professionals', label: 'Professionals', hint: 'Every active therapist account', icon: <Stethoscope className="h-4 w-4" /> },
  { value: 'clients', label: 'Clients', hint: 'Every active client account', icon: <UserRound className="h-4 w-4" /> },
  { value: 'everyone', label: 'Everyone', hint: 'Professionals and clients', icon: <UsersRound className="h-4 w-4" /> },
  { value: 'selected', label: 'Specific people', hint: 'Only the accounts you pick', icon: <UserRoundCheck className="h-4 w-4" /> },
];

const COPY = {
  announcement: {
    title: 'Email announcement',
    description: 'Product news for professionals who opted in to updates.',
    endpoint: '/api/admin/messages/broadcast',
    footer: 'You are receiving this because you opted in to STAAD product updates. Unsubscribe or turn off Marketing emails in Profile.',
    subjectPlaceholder: 'e.g. New: session summaries in your dashboard',
    bodyPlaceholder: 'Write the update. Leave a blank line between paragraphs.',
    noun: 'announcement',
  },
  alert: {
    title: 'System alert',
    description: 'A service notice sent to every active account in the audience you choose.',
    endpoint: '/api/admin/messages/system-alert',
    footer: "This is a service notice about STAAD. It isn't marketing, so it goes to every account it affects.",
    subjectPlaceholder: 'e.g. Scheduled maintenance on Sunday, 2–3 AM IST',
    bodyPlaceholder: 'Say what is happening, when, what people need to do (if anything), and where to get help.',
    noun: 'system alert',
  },
} as const;

type Counts = Record<Group, number> | { announcement: number };

function ComposeModal({ kind, open, onClose }: { kind: Kind; open: boolean; onClose: () => void }) {
  const copy = COPY[kind];
  const [audience, setAudience] = useState<Audience | null>(null);
  const [picked, setPicked] = useState<Person[]>([]);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [counts, setCounts] = useState<Counts | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);

  // Count the recipients each time the dialog opens, so the numbers are current.
  useEffect(() => {
    if (!open) return;
    setConfirming(false);
    setCounts(null);
    let live = true;
    adminFetch<{ recipients?: number; counts?: Record<Group, number> }>(copy.endpoint, { method: 'POST', json: { dryRun: true }, action: 'count the recipients' })
      .then((res) => live && setCounts(kind === 'alert' ? res.counts! : { announcement: res.recipients ?? 0 }))
      .catch((e) => live && toast(caughtErrorMessage(e, 'count the recipients'), 'error'));
    return () => {
      live = false;
    };
  }, [open, kind, copy.endpoint]);

  const countFor = (a: Audience): number | null =>
    a === 'selected' ? picked.length : counts == null ? null : (counts as Record<Group, number>)[a];
  const recipients =
    kind === 'announcement' ? (counts == null ? null : (counts as { announcement: number }).announcement) : audience ? countFor(audience) : null;
  const ready = !!subject.trim() && !!body.trim() && (kind === 'announcement' || !!audience) && recipients != null && recipients > 0;

  const close = () => {
    if (!sending) onClose();
  };

  const send = async () => {
    setSending(true);
    try {
      const res = await adminFetch<{ ok: boolean; sent: number; recipients: number; failures: string[] }>(copy.endpoint, {
        method: 'POST',
        json: kind === 'alert' ? { audience, subject, body, ...(audience === 'selected' ? { userIds: picked.map((p) => p.id) } : {}) } : { subject, body },
        action: `send the ${copy.noun}`,
      });
      if (res.ok) {
        toast(`${kind === 'alert' ? 'System alert' : 'Announcement'} emailed to ${num(res.sent)} ${res.sent === 1 ? 'person' : 'people'}.`);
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
    kind === 'announcement' ? 'opted-in professionals' : audience === 'selected' ? (picked.length === 1 ? 'person you picked' : 'people you picked') : AUDIENCES.find((a) => a.value === audience)?.label.toLowerCase();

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
              Send now to {num(recipients)}
            </Btn>
          </>
        ) : (
          <>
            <Btn variant="ghost" onClick={close}>Cancel</Btn>
            <Btn icon={<Send className="h-4 w-4" />} onClick={() => setConfirming(true)} disabled={!ready}>
              Review and send
            </Btn>
          </>
        )
      }
    >
      <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,0.95fr)]">
        {/* ── Compose ── */}
        <div className="space-y-4">
          {kind === 'alert' ? (
            <div className="space-y-1.5">
              <p className="text-sm font-semibold" style={{ color: 'var(--ink-muted)' }}>Who gets it</p>
              <div role="radiogroup" aria-label="Who gets it" className="grid grid-cols-2 gap-2">
                {AUDIENCES.map((a) => {
                  const selected = audience === a.value;
                  const count = countFor(a.value);
                  return (
                    <button
                      key={a.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={confirming}
                      onClick={() => setAudience(a.value)}
                      className="flex flex-col items-start gap-1 rounded-xl px-3 py-2.5 text-left transition-colors disabled:opacity-60"
                      style={{
                        background: selected ? 'var(--sage-light)' : 'var(--glass-bg)',
                        border: `1.5px solid ${selected ? 'var(--sage)' : 'var(--glass-border)'}`,
                        color: 'var(--ink)',
                      }}
                    >
                      <span className="flex items-center gap-1.5 text-sm font-semibold" style={{ color: selected ? 'var(--sage)' : 'var(--ink)' }}>
                        {a.icon}
                        {a.label}
                      </span>
                      <span className="text-xs" style={{ color: 'var(--ink-muted)' }}>{a.hint}</span>
                      <span className="text-xs font-semibold" style={{ color: 'var(--ink)' }}>
                        {a.value === 'selected' && !count ? 'Search and pick' : count == null ? 'Counting…' : `${num(count)} ${count === 1 ? 'person' : 'people'}`}
                      </span>
                    </button>
                  );
                })}
              </div>
              {audience === 'selected' && <PeoplePicker picked={picked} onChange={setPicked} disabled={confirming} />}
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3 rounded-xl px-3 py-2.5" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
              <span className="flex items-center gap-2 text-sm" style={{ color: 'var(--ink)' }}>
                <Stethoscope className="h-4 w-4" style={{ color: 'var(--sage)' }} />
                Professionals who opted in
              </span>
              <span className="text-sm font-semibold" style={{ color: 'var(--ink)' }}>
                {recipients == null ? 'Counting…' : `${num(recipients)} ${recipients === 1 ? 'person' : 'people'}`}
              </span>
            </div>
          )}

          <Field label="Subject">
            <Input value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={200} placeholder={copy.subjectPlaceholder} disabled={confirming} />
            <p className="text-right text-xs" style={{ color: 'var(--ink-muted)' }}>{subject.length}/200</p>
          </Field>
          <Field label="Message" hint="Plain text. Leave a blank line between paragraphs.">
            <Textarea rows={9} value={body} onChange={(e) => setBody(e.target.value)} maxLength={20000} placeholder={copy.bodyPlaceholder} disabled={confirming} />
          </Field>

          {counts != null && recipients === 0 && audience !== 'selected' && (
            <p className="text-sm" style={{ color: '#b45309' }}>
              {kind === 'announcement' ? 'No professional has opted in to product updates yet, so there is no one to send to.' : 'There are no active accounts in this audience.'}
            </p>
          )}
        </div>

        {/* ── Preview ── */}
        <div className="space-y-1.5">
          <p className="text-sm font-semibold" style={{ color: 'var(--ink-muted)' }}>Preview</p>
          <EmailPreview subject={subject} body={body} footer={copy.footer} branded={kind === 'alert'} />
        </div>
      </div>

      {confirming && (
        <div
          role="alert"
          className="mt-4 flex items-start gap-3 rounded-xl px-4 py-3 text-sm"
          style={kind === 'alert' ? { background: 'rgba(217,119,6,0.12)', border: '1px solid rgba(217,119,6,0.3)', color: 'var(--ink)' } : { background: 'var(--sage-light)', border: '1px solid var(--glass-border)', color: 'var(--ink)' }}
        >
          <Send className="mt-0.5 h-4 w-4 shrink-0" style={{ color: kind === 'alert' ? '#b45309' : 'var(--sage)' }} />
          <span>
            This emails <strong>{num(recipients)}</strong> {audienceLabel} right away, one email each. Sent emails can't be recalled, so check the subject and message once more.
          </span>
        </div>
      )}
    </Modal>
  );
}

/** Roughly how the email looks in an inbox (the server renders the real one). */
function EmailPreview({ subject, body, footer, branded }: { subject: string; body: string; footer: string; branded: boolean }) {
  const paragraphs = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const muted = '#5b4632';
  return (
    <div className="overflow-hidden rounded-xl" style={{ background: '#f6f0e3', border: '1px solid var(--glass-border)' }}>
      <div className="px-4 py-2.5 text-xs" style={{ background: '#ffffff', borderBottom: '1px solid #e4d9c4', color: muted }}>
        <div className="truncate"><span className="font-semibold">From:</span> STAAD</div>
        <div className="truncate"><span className="font-semibold">Subject:</span> <span style={{ color: '#2C1F0E' }}>{subject.trim() || 'Your subject'}</span></div>
      </div>
      <div className="p-3">
        <div className="rounded-lg" style={{ background: '#ffffff', border: '1px solid #e4d9c4' }}>
          {branded && <div className="px-4 pt-3 text-[11px] font-bold tracking-[3px]" style={{ color: '#8B6340' }}>STAAD</div>}
          <div className="max-h-64 overflow-y-auto px-4 py-2 text-[13px] leading-relaxed" style={{ color: '#2C1F0E' }}>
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

// ─── People picker (system alert → Specific people) ──────────────────────────

/** Search accounts by email and collect them as removable chips. */
function PeoplePicker({ picked, onChange, disabled }: { picked: Person[]; onChange: (p: Person[]) => void; disabled: boolean }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Person[]>([]);
  const [searching, setSearching] = useState(false);

  // Search 300 ms after typing stops; ignore answers to an older query.
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }
    let live = true;
    setSearching(true);
    const t = setTimeout(() => {
      adminFetch<{ people: Person[] }>(`/api/admin/messages/recipients?q=${encodeURIComponent(term)}`, { action: 'search for people' })
        .then((res) => live && setResults(res.people))
        .catch((e) => live && toast(caughtErrorMessage(e, 'search for people'), 'error'))
        .finally(() => live && setSearching(false));
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);

  const pickedIds = new Set(picked.map((p) => p.id));
  const full = picked.length >= MAX_SELECTED;
  const add = (person: Person) => {
    if (pickedIds.has(person.id) || full) return;
    onChange([...picked, person]);
  };
  const remove = (id: string) => onChange(picked.filter((p) => p.id !== id));

  return (
    <div className="space-y-2 pt-1">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2" style={{ color: 'var(--ink-muted)' }} />
        <Input
          aria-label="Search people by email"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search by email…"
          disabled={disabled || full}
          style={{ paddingLeft: 34 }}
        />
      </div>

      {q.trim().length >= 2 && (
        <div className="max-h-48 overflow-y-auto rounded-xl" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
          {searching && !results.length ? (
            <p className="px-3 py-2.5 text-sm" style={{ color: 'var(--ink-muted)' }}>Searching…</p>
          ) : !results.length ? (
            <p className="px-3 py-2.5 text-sm" style={{ color: 'var(--ink-muted)' }}>No active account matches “{q.trim()}”.</p>
          ) : (
            results.map((person) => {
              const already = pickedIds.has(person.id);
              return (
                <button
                  key={person.id}
                  type="button"
                  onClick={() => add(person)}
                  disabled={already || disabled}
                  className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--sage-light)] disabled:cursor-default disabled:hover:bg-transparent"
                  style={{ color: 'var(--ink)', borderBottom: '1px solid var(--glass-border)' }}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-semibold">{person.name || person.email}</span>
                    {person.name && <span className="block truncate text-xs" style={{ color: 'var(--ink-muted)' }}>{person.email}</span>}
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <Badge tone={person.role === 'THERAPIST' ? 'info' : 'neutral'}>{person.role === 'THERAPIST' ? 'Professional' : 'Client'}</Badge>
                    <span className="text-xs font-semibold" style={{ color: already ? 'var(--ink-muted)' : 'var(--sage)' }}>{already ? 'Added' : 'Add'}</span>
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}

      {picked.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {picked.map((person) => (
            <span
              key={person.id}
              className="inline-flex max-w-full items-center gap-1 rounded-full py-1 pl-3 pr-1.5 text-xs font-semibold"
              style={{ background: 'var(--sage-light)', color: 'var(--ink)', border: '1px solid var(--glass-border)' }}
            >
              <span className="truncate">{person.name || person.email}</span>
              <button
                type="button"
                aria-label={`Remove ${person.name || person.email}`}
                onClick={() => remove(person.id)}
                disabled={disabled}
                className="rounded-full p-0.5 disabled:opacity-50"
                style={{ color: 'var(--ink-muted)' }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          ))}
          {picked.length > 1 && !disabled && (
            <button type="button" onClick={() => onChange([])} className="px-1.5 text-xs font-semibold underline" style={{ color: 'var(--ink-muted)' }}>
              Clear all
            </button>
          )}
        </div>
      ) : (
        <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>Type at least 2 letters of an email address, then pick people from the list.</p>
      )}
      {full && <p className="text-xs" style={{ color: '#b45309' }}>You can pick up to {MAX_SELECTED} people. For more, send to a whole group.</p>}
    </div>
  );
}
