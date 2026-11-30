'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, Mail, MessageCircle, Send } from 'lucide-react';
import { useAuthStore } from '@/store/useAuthStore';
import { auth } from '@/lib/firebase';
import { DsDialog, Drawer, Field, Spinner, toast } from './ui';
import {
  DAY_NAMES,
  DEFAULT_DURATION,
  clientEmail,
  createSession,
  describeAvailability,
  fmtDayTime,
  fromInputs,
  fullName,
  loadAvailability,
  saveAvailability,
  sessionClientId,
  sessionRoomUrl,
  toDateInput,
  toTimeInput,
  updateSchedule,
  withinAvailability,
  type Availability,
  type PracticeClient,
  type PracticeSession,
} from '@/lib/practice';
import { apiFetch } from '@/lib/api';
import { usePracticeData } from '@/hooks/usePracticeData';
import { apiErrorMessage, caughtErrorMessage } from '@/lib/apiError';
import { whatsappLink } from '@/lib/whatsapp';
import { MODULE_CATEGORIES, resolveAllowedModuleIds } from '@/lib/modules';

const DURATIONS = [30, 45, 50, 60, 80];

/** Sensible default slot: the next half hour (≥30 min out) today, or 10:00 on another day. */
function defaultStart(day?: Date) {
  const now = new Date();
  if (day && day.toDateString() !== now.toDateString()) {
    const d = new Date(day);
    d.setHours(10, 0, 0, 0);
    return d;
  }
  const t = new Date(now.getTime() + 30 * 60_000);
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() <= 30 ? 30 : 60);
  return t;
}

function NoClients({ onAddClient }: { onAddClient?: () => void }) {
  return (
    <div className="rounded-2xl p-4 text-[13.5px]" style={{ background: 'var(--ds-surface-2)', color: 'var(--ds-muted)' }}>
      You don&apos;t have any clients yet. Invite one first — once they sign up with your link you can book sessions with them.
      {onAddClient && (
        <button className="ds-btn ds-btn-sm ds-btn-clay mt-3 flex" onClick={onAddClient}>
          Add a client
        </button>
      )}
    </div>
  );
}

/* ─────────────────────────── Book session ─────────────────────────── */

export function BookSessionDialog({
  open,
  onOpenChange,
  clients,
  defaultClientId,
  defaultDay,
  onBooked,
  onAddClient,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clients: PracticeClient[];
  defaultClientId?: string;
  defaultDay?: Date;
  onBooked?: (session: PracticeSession) => void;
  onAddClient?: () => void;
}) {
  const { profile } = useAuthStore();
  const [clientId, setClientId] = useState('');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [duration, setDuration] = useState(DEFAULT_DURATION);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    const start = defaultStart(defaultDay);
    setClientId(defaultClientId ?? clients[0]?.id ?? '');
    setDate(toDateInput(start));
    setTime(toTimeInput(start));
    setDuration(DEFAULT_DURATION);
    // Reset only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const availability = useMemo(() => (open ? loadAvailability(profile?.id) : null), [open, profile?.id]);
  const when = fromInputs(date, time);
  const outside = when && availability ? !withinAvailability(when, duration, availability) : false;

  const submit = async () => {
    if (!profile?.id) return;
    if (!clientId) return void toast('Choose a client.', 'warning');
    if (!when) return void toast('Pick a date and time.', 'warning');
    if (when.getTime() < Date.now() - 60_000) return void toast('Pick a time in the future.', 'warning');
    setSaving(true);
    try {
      const { session } = await createSession(profile.id, clientId, when, duration, true);
      toast(`Session booked for ${fmtDayTime(when)}.`);
      onOpenChange(false);
      onBooked?.(session);
    } catch (e) {
      toast(caughtErrorMessage(e, 'book this session'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <DsDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Book a session"
      description="The session appears on your schedule and on the client's dashboard."
      footer={
        clients.length > 0 && (
          <>
            <button className="ds-btn ds-btn-ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </button>
            <button className="ds-btn ds-btn-clay" onClick={submit} disabled={saving}>
              {saving && <Loader2 className="animate-spin" />}
              Book session
            </button>
          </>
        )
      }
    >
      {clients.length === 0 ? (
        <NoClients onAddClient={onAddClient} />
      ) : (
        <div className="space-y-4">
          <Field label="Client" htmlFor="book-client">
            <select id="book-client" className="ds-input" value={clientId} onChange={(e) => setClientId(e.target.value)}>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {fullName(c)}
                </option>
              ))}
            </select>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Date" htmlFor="book-date">
              <input id="book-date" type="date" className="ds-input" value={date} min={toDateInput(new Date())} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Time" htmlFor="book-time">
              <input id="book-time" type="time" className="ds-input" value={time} onChange={(e) => setTime(e.target.value)} />
            </Field>
          </div>
          <Field label="Duration" htmlFor="book-duration">
            <select id="book-duration" className="ds-input" value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
              {DURATIONS.map((m) => (
                <option key={m} value={m}>
                  {m} minutes
                </option>
              ))}
            </select>
          </Field>
          {outside && availability && (
            <p className="rounded-xl px-3 py-2.5 text-[12.5px]" style={{ background: 'var(--ds-amber-soft)', color: 'var(--ds-amber)' }}>
              This is outside your working hours ({describeAvailability(availability)}). You can still book it.
            </p>
          )}
        </div>
      )}
    </DsDialog>
  );
}

/* ─────────────────────────── Start / launch session ─────────────────────────── */

export function StartSessionDialog({
  open,
  onOpenChange,
  clients,
  sessions = [],
  defaultClientId,
  moduleId,
  moduleName,
  onAddClient,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clients: PracticeClient[];
  sessions?: PracticeSession[];
  defaultClientId?: string;
  moduleId?: string;
  moduleName?: string;
  onAddClient?: () => void;
}) {
  const router = useRouter();
  const { profile } = useAuthStore();
  // Re-syncs the shared sessions (dashboard, schedule) after ending one here.
  const { refresh: refreshPractice } = usePracticeData();
  const [clientId, setClientId] = useState('');
  const [starting, setStarting] = useState(false);
  const [patientLink, setPatientLink] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  // When the started session is (or was) scheduled for, for the WhatsApp message.
  const [sessionAt, setSessionAt] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [emailing, setEmailing] = useState(false);
  const [pickedModule, setPickedModule] = useState('');
  // '' = auto (reuse a due session or open a new one), 'new' = force a new room, else a session id.
  const [pickedSession, setPickedSession] = useState('');
  // Live sessions ended from this dialog (hidden at once; the parent's list
  // only refreshes on its next load), and the one being ended right now.
  const [endedIds, setEndedIds] = useState<Set<string>>(new Set());
  const [endingId, setEndingId] = useState<string | null>(null);

  const allowedModules = useMemo(() => new Set(resolveAllowedModuleIds(profile)), [profile]);

  useEffect(() => {
    if (!open) return;
    setClientId(defaultClientId ?? clients[0]?.id ?? '');
    setPickedModule(moduleId ?? '');
    setPickedSession('');
    setStarting(false);
    setPatientLink(null);
    setSessionId(null);
    setSessionAt(null);
    setCopied(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // The selected client's live and upcoming sessions, soonest first.
  const clientSessions = useMemo(
    () =>
      sessions
        .filter(
          (s) =>
            sessionClientId(s) === clientId &&
            !endedIds.has(s.id) &&
            (s.status === 'ACTIVE' ||
              (s.status === 'SCHEDULED' && new Date(s.scheduledAt).getTime() > Date.now() - 60 * 60_000))
        )
        .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime()),
    [sessions, clientId, endedIds]
  );

  // Reuse a session that's live or due within the hour instead of opening a second room.
  const due = clientSessions.find(
    (s) => s.status === 'ACTIVE' || Math.abs(new Date(s.scheduledAt).getTime() - Date.now()) < 60 * 60_000
  );
  const existing =
    pickedSession === 'new' ? undefined : pickedSession ? clientSessions.find((s) => s.id === pickedSession) ?? due : due;

  const start = async () => {
    if (!profile?.id || !clientId) return void toast('Choose a client.', 'warning');
    setStarting(true);
    try {
      const id = existing?.id ?? (await createSession(profile.id, clientId, new Date())).session.id;
      // Get (or create) the patient join link for this session.
      const res = await apiFetch(`/api/sessions/${id}/guest-link`, { method: 'POST' });
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'create the session link'));
      const data = await res.json().catch(() => ({}));
      setSessionId(id);
      setSessionAt(existing?.scheduledAt ?? new Date().toISOString());
      setPatientLink(`${window.location.origin}/join/${data.token}`);
      setStarting(false);
      toast('Session link is ready. Send it to the client on WhatsApp or by email, or copy it.');
    } catch (e) {
      toast(caughtErrorMessage(e, 'start the session'), 'error');
      setStarting(false);
    }
  };

  // A session left "Live" (the call was closed without ending it): complete
  // it, which also expires the patient's link.
  const endLive = async (id: string) => {
    setEndingId(id);
    try {
      const res = await apiFetch(`/api/sessions/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'end' }),
      });
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'end the session'));
      setEndedIds((prev) => new Set(prev).add(id));
      if (pickedSession === id) setPickedSession('');
      // So Today's Schedule and the schedule stop showing it as live.
      refreshPractice().catch(() => {});
      toast("Session ended. Its patient link no longer works.");
    } catch (e) {
      toast(caughtErrorMessage(e, 'end the session'), 'error');
    } finally {
      setEndingId(null);
    }
  };

  const joinVideo = () => {
    if (sessionId) router.push(sessionRoomUrl(sessionId, pickedModule || undefined));
  };

  // Opens WhatsApp with the join link ready to send, in the client's chat when
  // they have a number on file.
  const sendOnWhatsApp = () => {
    if (!patientLink) return;
    const client = clients.find((c) => c.id === clientId);
    const therapist = fullName(profile);
    const when = sessionAt ? fmtDayTime(sessionAt) : null;
    const text = [
      `Hi ${client?.firstName || 'there'},`,
      '',
      `${therapist ? `*${therapist}*` : 'Your therapist'} is ready for your STAAD therapy session${when ? ` (${when})` : ''}.`,
      '',
      `*Join here:* ${patientLink}`,
      '',
      '*Before you join:*',
      '• Use a phone or laptop with a working camera and microphone.',
      '• Open the link in Chrome or Safari and allow camera and microphone access.',
      '• Sit somewhere quiet and private with a good internet connection.',
      '',
      'This link is only for you and this session, so please don\'t share it. It stops working when the session ends.',
      'If you have trouble joining, reply to this message.',
      '',
      therapist ? `– ${therapist}, STAAD` : '– STAAD',
    ].join('\n');
    window.open(whatsappLink(text, client?.phoneNumber), '_blank', 'noopener');
  };

  // The server emails the link to the client's address on file (it builds the
  // link and picks the recipient itself).
  const sendByEmail = async () => {
    if (!sessionId) return;
    setEmailing(true);
    try {
      const res = await apiFetch(`/api/sessions/${sessionId}/email-link`, { method: 'POST' });
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'email the session link'));
      const data = await res.json().catch(() => ({}));
      const to: string[] = data.sentTo ?? [];
      toast(to.length ? `Session link emailed to ${to.join(', ')}.` : 'Session link emailed.');
    } catch (e) {
      toast(caughtErrorMessage(e, 'email the session link'), 'error');
    } finally {
      setEmailing(false);
    }
  };

  const copyLink = async () => {
    if (!patientLink) return;
    try {
      await navigator.clipboard.writeText(patientLink);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast('Could not copy — select the link and copy it manually.', 'error');
    }
  };

  return (
    <DsDialog
      open={open}
      onOpenChange={onOpenChange}
      title={moduleName ? `Launch ${moduleName}` : 'Start a new session'}
      description={
        moduleName
          ? 'Choose the client. The session room opens with this module ready to go.'
          : 'Open a live session room with a client right now.'
      }
      footer={
        patientLink ? (
          <>
            <button className="ds-btn ds-btn-ghost" onClick={() => onOpenChange(false)}>
              Close
            </button>
            <button className="ds-btn ds-btn-primary" onClick={joinVideo}>
              Join video room
            </button>
          </>
        ) : (
          clients.length > 0 && (
            <>
              <button className="ds-btn ds-btn-ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </button>
              <button className="ds-btn ds-btn-primary" onClick={start} disabled={starting || !clientId}>
                {starting && <Loader2 className="animate-spin" />}
                {existing ? `Join ${existing.status === 'ACTIVE' ? 'live' : 'scheduled'} session` : 'Start session'}
              </button>
            </>
          )
        )
      }
    >
      {patientLink ? (
        <div className="space-y-4">
          <p className="ds-muted text-[13px]">
            Share this link with the patient — they open it on their phone/laptop to join.
            Join the video room once they&apos;re ready.
          </p>
          <div className="flex items-center gap-2 rounded-xl p-2 pl-3" style={{ background: 'var(--ds-surface-2)', border: '1px solid var(--ds-border)' }}>
            <span className="flex-1 truncate text-[13px]" style={{ color: 'var(--ds-ink)' }}>{patientLink}</span>
            <button className="ds-btn ds-btn-sm ds-btn-primary" onClick={copyLink}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          {(() => {
            const client = clients.find((c) => c.id === clientId);
            const email = clientEmail(client);
            // WhatsApp first: the browser only allows opening a new tab
            // straight from the click, not after waiting for the email request.
            const sendBoth = () => {
              sendOnWhatsApp();
              void sendByEmail();
            };
            return (
              <div className="space-y-2.5">
                <p className="text-[12px] font-semibold uppercase tracking-wide" style={{ color: 'var(--ds-muted)' }}>
                  Send to {client?.firstName || 'the client'}
                </p>
                <div className="grid grid-cols-2 gap-2.5">
                  <button className="ds-btn ds-btn-outline" onClick={sendOnWhatsApp}>
                    <MessageCircle />
                    WhatsApp
                  </button>
                  <button
                    className="ds-btn ds-btn-outline"
                    onClick={sendByEmail}
                    disabled={emailing || !email}
                    title={email ? `Email the link to ${email}` : 'Add an email address for this client first (Edit on their page).'}
                  >
                    {emailing ? <Loader2 className="animate-spin" /> : <Mail />}
                    Email
                  </button>
                </div>
                {email ? (
                  <button className="ds-btn ds-btn-clay-outline w-full" onClick={sendBoth} disabled={emailing}>
                    <Send />
                    Send on both
                  </button>
                ) : (
                  <p className="ds-muted text-[12.5px]">
                    No email address on file. Add one with Edit on the client&apos;s page to send the link by email too.
                  </p>
                )}
              </div>
            );
          })()}
        </div>
      ) : clients.length === 0 ? (
        <NoClients onAddClient={onAddClient} />
      ) : (
        <div className="space-y-4">
          <Field label="Client" htmlFor="start-client">
            <select
              id="start-client"
              className="ds-input"
              value={clientId}
              onChange={(e) => {
                setClientId(e.target.value);
                setPickedSession('');
              }}
            >
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {fullName(c)}
                </option>
              ))}
            </select>
          </Field>
          {!moduleName && (
            <Field label="Module (optional)" htmlFor="start-module">
              <select id="start-module" className="ds-input" value={pickedModule} onChange={(e) => setPickedModule(e.target.value)}>
                <option value="">No module — start with video only</option>
                {MODULE_CATEGORIES.map((c) => {
                  const mods = c.modules.filter((m) => allowedModules.has(m.id));
                  return mods.length > 0 ? (
                    <optgroup key={c.id} label={c.name}>
                      {mods.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.emoji} {m.name}
                        </option>
                      ))}
                    </optgroup>
                  ) : null;
                })}
              </select>
            </Field>
          )}
          {clientSessions.length === 0 ? (
            <Field label="Scheduled sessions">
              <p
                className="rounded-xl px-3 py-2.5 text-[13px]"
                style={{ background: 'var(--ds-surface-2)', border: '1px solid var(--ds-border)', color: 'var(--ds-muted)' }}
              >
                No upcoming sessions scheduled with this client — a new session will start now.
              </p>
            </Field>
          ) : (
            <Field label="Scheduled sessions">
              <div className="space-y-2" role="radiogroup">
                {[...clientSessions.map((s) => ({ id: s.id, session: s })), { id: 'new', session: undefined }].map(({ id, session }) => {
                  const selected = session ? existing?.id === id : !existing;
                  const live = session?.status === 'ACTIVE';
                  return (
                    <div key={id} className="flex items-center gap-2">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setPickedSession(id)}
                        className="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left text-[13.5px]"
                        style={{
                          background: 'var(--ds-surface-2)',
                          border: `1px solid ${selected ? 'var(--ds-ink)' : 'var(--ds-border)'}`,
                          color: 'var(--ds-ink)',
                        }}
                      >
                        <span className="truncate">
                          {session ? fmtDayTime(session.scheduledAt) : 'New session now'}
                        </span>
                        {live && (
                          <span className="text-[12px] font-medium" style={{ color: 'var(--ds-green)' }}>
                            Live
                          </span>
                        )}
                      </button>
                      {live && (
                        <button
                          type="button"
                          className="ds-btn ds-btn-sm ds-btn-ghost"
                          onClick={() => endLive(id)}
                          disabled={endingId !== null}
                          title="End this session. The patient's link stops working."
                        >
                          {endingId === id && <Loader2 className="animate-spin" />}
                          End
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </Field>
          )}
          {existing && (
            <p className="ds-muted text-[12.5px]">
              {existing.status === 'ACTIVE' ? 'This client already has a live session' : `Starting the session at ${fmtDayTime(existing.scheduledAt)}`}{' '}
              — you&apos;ll join that room.
            </p>
          )}
        </div>
      )}
    </DsDialog>
  );
}

/* ─────────────────────────── Add / edit client ─────────────────────────── */

/** True when a YYYY-MM-DD date of birth is under 18 years ago (same rule as the server). */
function isUnder18(dob: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob);
  if (!m) return false;
  const eighteenth = new Date(Number(m[1]) + 18, Number(m[2]) - 1, Number(m[3]));
  return eighteenth.getTime() > Date.now();
}

/** True for clients the therapist added (or invite guests): their profile is
 *  the therapist's to edit or delete. Clients with their own sign-in own theirs. */
export function isEditableClient(c: PracticeClient | null | undefined) {
  return !!c && (c.userId.startsWith('client:') || c.userId.startsWith('guest:'));
}

/** Adds a client, or edits one when `client` is given. */
export function AddClientDialog({
  open,
  onOpenChange,
  onCreated,
  client,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: () => void;
  client?: PracticeClient | null;
}) {
  const editing = !!client;
  const { profile } = useAuthStore();
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [diagnosis, setDiagnosis] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [gender, setGender] = useState('');
  // Consent to store the client's data; for a minor, from a parent or lawful
  // guardian, whose name is recorded (the server enforces both).
  const [guardianName, setGuardianName] = useState('');
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [link, setLink] = useState('');
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setFirstName(client?.firstName ?? '');
      setLastName(client?.lastName ?? '');
      setDiagnosis((client?.diagnosis ?? []).join(', '));
      setPhone(client?.phoneNumber ?? '');
      setEmail(client?.parentEmail ?? '');
      // Stored as UTC midnight of the date the therapist picked.
      setDateOfBirth(client?.dateOfBirth ? client.dateOfBirth.slice(0, 10) : '');
      setGender(client?.gender ?? '');
      setGuardianName(client?.guardianName ?? '');
      setConsentConfirmed(false);
      setLink('');
      setCopied(false);
    }
  }, [open, client]);

  const minor = isUnder18(dateOfBirth);
  // When editing, consent was already confirmed when the client was added; it
  // is asked again only for a minor whose guardian is new or not yet on record.
  const needsConsent =
    !editing || (minor && (!client?.guardianConsentAt || guardianName.trim() !== (client?.guardianName ?? '')));

  const submit = async () => {
    if (!profile?.id) return;
    if (!firstName.trim()) return void toast("Enter the client's first name.", 'warning');
    if (!dateOfBirth) return void toast("Enter the client's date of birth.", 'warning');
    if (minor && !guardianName.trim()) return void toast("Enter the parent or guardian's name.", 'warning');
    if (needsConsent && !consentConfirmed) {
      return void toast(
        minor
          ? "Confirm that you have consent from the child's parent or lawful guardian."
          : "Confirm that you have the client's consent to store their information.",
        'warning'
      );
    }
    setSaving(true);
    try {
      const res = await apiFetch(editing ? `/api/clients/${client!.id}` : '/api/clients', {
        method: editing ? 'PATCH' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${await auth.currentUser?.getIdToken()}`,
        },
        body: JSON.stringify({
          therapistId: profile.id,
          firstName: firstName.trim(),
          lastName: lastName.trim(),
          diagnosis: diagnosis.split(',').map((d) => d.trim()).filter(Boolean),
          phoneNumber: phone,
          email: email.trim(),
          dateOfBirth,
          gender,
          consentConfirmed,
          guardianName: minor ? guardianName.trim() : undefined,
        }),
      });
      const action = editing ? 'save the client' : 'add a client';
      if (!res.ok) throw new Error(await apiErrorMessage(res, action));
      const name = [firstName.trim(), lastName.trim()].filter(Boolean).join(' ');
      toast(editing ? `${name}'s details were saved.` : `${name} was added to your clients.`);
      onCreated?.();
      onOpenChange(false);
    } catch (e) {
      toast(caughtErrorMessage(e, editing ? 'save the client' : 'add a client'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast('Could not copy — select the link and copy it manually.', 'error');
    }
  };

  const message = `You're invited to a STAAD therapy session. Sign up here: ${link}`;

  return (
    <DsDialog
      open={open}
      onOpenChange={onOpenChange}
      title={editing ? 'Edit client' : 'Add a new client'}
      description={
        editing
          ? "Update this client's details."
          : 'Add the client to your caseload. No session or invite link is created.'
      }
      footer={
        <>
          <button className="ds-btn ds-btn-ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </button>
          <button className="ds-btn ds-btn-clay" onClick={submit} disabled={saving || (needsConsent && !consentConfirmed)}>
            {saving && <Loader2 className="animate-spin" />}
            {editing ? 'Save changes' : 'Add Client'}
          </button>
        </>
      }
    >
      <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <Field label="First name" htmlFor="client-first">
              <input id="client-first" className="ds-input" value={firstName} onChange={(e) => setFirstName(e.target.value)} placeholder="Isha" autoFocus />
            </Field>
            <Field label="Last name" htmlFor="client-last">
              <input id="client-last" className="ds-input" value={lastName} onChange={(e) => setLastName(e.target.value)} placeholder="Maurya" />
            </Field>
          </div>
          <Field label="Conditions" htmlFor="client-dx" hint="Separate with commas, e.g. Anxiety, ADHD">
            <input id="client-dx" className="ds-input" value={diagnosis} onChange={(e) => setDiagnosis(e.target.value)} placeholder="Anxiety, ADHD" />
          </Field>
          <Field label="WhatsApp number" htmlFor="client-phone" hint="Include the country code. Used for Send on WhatsApp when you share the session link.">
            <input
              id="client-phone"
              className="ds-input"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="+91 98765 43210"
              inputMode="tel"
            />
          </Field>
          <Field label="Email" htmlFor="client-email">
            <input
              id="client-email"
              type="email"
              className="ds-input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="isha@example.com"
              inputMode="email"
              autoComplete="off"
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Date of birth" htmlFor="client-dob">
              <input
                id="client-dob"
                type="date"
                className="ds-input"
                value={dateOfBirth}
                onChange={(e) => setDateOfBirth(e.target.value)}
                max={toDateInput(new Date())}
                required
                aria-required="true"
              />
            </Field>
            <Field label="Gender (optional)" htmlFor="client-gender">
              <select id="client-gender" className="ds-input" value={gender} onChange={(e) => setGender(e.target.value)}>
                <option value="">Select</option>
                <option value="Female">Female</option>
                <option value="Male">Male</option>
                <option value="Non-binary">Non-binary</option>
                <option value="Other">Other</option>
                <option value="Prefer not to say">Prefer not to say</option>
              </select>
            </Field>
          </div>
          {minor && (
            <Field
              label="Parent or guardian's name"
              htmlFor="client-guardian"
              hint="This client is under 18, so consent must come from a parent or lawful guardian."
            >
              <input
                id="client-guardian"
                className="ds-input"
                value={guardianName}
                onChange={(e) => setGuardianName(e.target.value)}
                autoComplete="off"
                required
                aria-required="true"
              />
            </Field>
          )}
          {needsConsent && (
          <label htmlFor="client-consent" className="flex items-start gap-2.5 text-[13.5px] leading-snug">
            <input
              id="client-consent"
              type="checkbox"
              checked={consentConfirmed}
              onChange={(e) => setConsentConfirmed(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0"
              required
            />
            <span>
              {minor
                ? "I have verifiable consent from this child's parent or lawful guardian to store their information in STAAD."
                : "I have this client's consent to store their information in STAAD."}{' '}
              <a href="/privacy#children" target="_blank" rel="noopener" className="underline">
                Why this is needed
              </a>
            </span>
          </label>
          )}
        </div>
    </DsDialog>
  );
}

/* ─────────────────────────── Reschedule / confirm ─────────────────────────── */

export function RescheduleDialog({
  session,
  onClose,
  onDone,
}: {
  session: PracticeSession | null;
  onClose: () => void;
  onDone?: () => void;
}) {
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!session) return;
    const current = new Date(session.scheduledAt);
    const start = current.getTime() > Date.now() ? current : defaultStart();
    setDate(toDateInput(start));
    setTime(toTimeInput(start));
  }, [session]);

  const submit = async () => {
    if (!session) return;
    const when = fromInputs(date, time);
    if (!when) return void toast('Pick a date and time.', 'warning');
    if (when.getTime() < Date.now() - 60_000) return void toast('Pick a time in the future.', 'warning');
    setSaving(true);
    try {
      await updateSchedule(session.id, 'reschedule', when);
      toast(`Session moved to ${fmtDayTime(when)}.`);
      onClose();
      onDone?.();
    } catch (e) {
      toast(caughtErrorMessage(e, 'reschedule this session'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <DsDialog
      open={!!session}
      onOpenChange={(o) => !o && onClose()}
      title="Reschedule session"
      description={session?.client ? `Choose a new time for ${fullName(session.client)}.` : undefined}
      footer={
        <>
          <button className="ds-btn ds-btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="ds-btn ds-btn-clay" onClick={submit} disabled={saving}>
            {saving && <Loader2 className="animate-spin" />}
            Save new time
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Date" htmlFor="rs-date">
            <input id="rs-date" type="date" className="ds-input" value={date} min={toDateInput(new Date())} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label="Time" htmlFor="rs-time">
            <input id="rs-time" type="time" className="ds-input" value={time} onChange={(e) => setTime(e.target.value)} />
          </Field>
        </div>
      </div>
    </DsDialog>
  );
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  body,
  confirmLabel,
  danger,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  body: React.ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (e) {
      toast(caughtErrorMessage(e, confirmLabel.toLowerCase()), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <DsDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={body}
      footer={
        <>
          <button className="ds-btn ds-btn-ghost" onClick={() => onOpenChange(false)}>
            Keep it
          </button>
          <button className={danger ? 'ds-btn ds-btn-danger' : 'ds-btn ds-btn-clay'} onClick={run} disabled={busy}>
            {busy && <Loader2 className="animate-spin" />}
            {confirmLabel}
          </button>
        </>
      }
    />
  );
}

/** Cancel-session confirmation wired to the API. */
export function CancelSessionDialog({
  session,
  onClose,
  onDone,
}: {
  session: PracticeSession | null;
  onClose: () => void;
  onDone?: () => void;
}) {
  return (
    <ConfirmDialog
      open={!!session}
      onOpenChange={(o) => !o && onClose()}
      title="Cancel this session?"
      body={
        session
          ? `${fullName(session.client) || 'The client'}'s session on ${fmtDayTime(session.scheduledAt)} will be marked as cancelled. You can reschedule it later.`
          : ''
      }
      confirmLabel="Cancel session"
      danger
      onConfirm={async () => {
        if (!session) return;
        await updateSchedule(session.id, 'cancel');
        toast(`${fullName(session.client) || 'The client'}'s session on ${fmtDayTime(session.scheduledAt)} was cancelled.`);
        onDone?.();
      }}
    />
  );
}

/* ─────────────────────────── Availability ─────────────────────────── */

function AvailabilityDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { profile } = useAuthStore();
  const [av, setAv] = useState<Availability>(() => loadAvailability());

  useEffect(() => {
    if (open) {
      setAv(loadAvailability(profile?.id));
    }
  }, [open, profile?.id]);

  const toggleDay = (d: number) =>
    setAv((a) => ({ ...a, days: a.days.includes(d) ? a.days.filter((x) => x !== d) : [...a.days, d] }));

  const save = () => {
    if (av.start >= av.end) return void toast('End time must be after start time.', 'warning');
    saveAvailability(profile?.id, av);
    toast('Your working hours were saved.');
    onOpenChange(false);
  };

  return (
    <DsDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Manage availability"
      description="Set your working hours. Bookings outside them are flagged. Saved in this browser."
      footer={
        <>
          <button className="ds-btn ds-btn-ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </button>
          <button className="ds-btn ds-btn-clay" onClick={save}>
            Save hours
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <p className="ds-label">Working days</p>
          <div className="flex flex-wrap gap-2">
            {[1, 2, 3, 4, 5, 6, 0].map((d) => (
              <button
                key={d}
                type="button"
                className={`ds-pill-tab ${av.days.includes(d) ? 'is-active' : ''}`}
                aria-pressed={av.days.includes(d)}
                onClick={() => toggleDay(d)}
              >
                {DAY_NAMES[d]}
              </button>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Start" htmlFor="av-start">
            <input id="av-start" type="time" className="ds-input" value={av.start} onChange={(e) => setAv({ ...av, start: e.target.value })} />
          </Field>
          <Field label="End" htmlFor="av-end">
            <input id="av-end" type="time" className="ds-input" value={av.end} onChange={(e) => setAv({ ...av, end: e.target.value })} />
          </Field>
        </div>
      </div>
    </DsDialog>
  );
}

/* ─────────────────────────── Session notes drawer ─────────────────────────── */

interface Note {
  id: string;
  content: string;
  createdAt: string;
}

export function NotesDrawer({
  session,
  onClose,
  onChanged,
}: {
  session: PracticeSession | null;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const { role, profile } = useAuthStore();
  const [notes, setNotes] = useState<Note[]>([]);
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!session) return;
    setDraft('');
    setLoading(true);
    apiFetch(`/api/notes?sessionId=${session.id}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(await apiErrorMessage(r, 'load the notes for this session'));
        return r.json();
      })
      .then((d) => setNotes(d.notes ?? []))
      .catch((e) => {
        setNotes([]);
        toast(caughtErrorMessage(e, 'load the notes for this session'), 'error');
      })
      .finally(() => setLoading(false));
  }, [session]);

  const add = async () => {
    if (!session || !profile?.id || !draft.trim()) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: session.id, therapistId: profile.id, content: draft.trim() }),
      });
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'save the note'));
      const d = await res.json();
      setNotes((prev) => [d.note, ...prev]);
      setDraft('');
      toast('Note saved.');
      onChanged?.();
    } catch (e) {
      toast(caughtErrorMessage(e, 'save the note'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={!!session}
      onClose={onClose}
      title="Session notes"
      subtitle={session ? `${fullName(session.client)} · ${fmtDayTime(session.scheduledAt)}` : undefined}
    >
      {loading ? (
        <div className="flex justify-center py-10">
          <Spinner className="h-6 w-6" />
        </div>
      ) : (
        <div className="space-y-4">
          {role === 'THERAPIST' && (
            <div className="space-y-2">
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="Add a note about this session…"
                rows={4}
                className="ds-input resize-y"
                aria-label="New note"
              />
              <div className="flex justify-end">
                <button className="ds-btn ds-btn-sm ds-btn-clay" onClick={add} disabled={saving || !draft.trim()}>
                  {saving ? <Loader2 className="animate-spin" /> : <Send />}
                  Save note
                </button>
              </div>
            </div>
          )}
          {notes.length === 0 ? (
            <p className="ds-muted py-6 text-center text-[13.5px]">No notes recorded for this session yet.</p>
          ) : (
            notes.map((n) => (
              <div key={n.id} className="rounded-2xl p-4" style={{ background: 'var(--ds-surface-2)', border: '1px solid var(--ds-border)' }}>
                <p className="whitespace-pre-wrap text-[14px]" style={{ color: 'var(--ds-ink)' }}>
                  {n.content}
                </p>
                <p className="ds-faint mt-2 text-[12px]">{fmtDayTime(n.createdAt)}</p>
              </div>
            ))
          )}
        </div>
      )}
    </Drawer>
  );
}
