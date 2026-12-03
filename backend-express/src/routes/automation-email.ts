import { Router, type Response } from 'express';
import { prisma } from '@/lib/core/db';
import { errorResponse } from '@/lib/http/apiError';
import { handle, queryParams, send } from '@/lib/http/reply';
import { rejectUnlessAutomation } from '@/lib/automation/auth';
import { getDoctorSessions } from '@/lib/automation/sessions';
import { istDateString, istRange, isValidDateString } from '@/lib/automation/time';
import { mailConfigured } from '@/lib/core/mail';
import { emailLink } from '@/lib/email/format';
import { sendServiceEmail } from '@/lib/email/notify';
import { clientEmails, therapistContact } from '@/lib/email/recipients';
import { dailyScheduleEmail, sessionLinkEmail, sessionReminderEmail } from '@/lib/email/templates';
import type { EmailContent } from '@/lib/email/layout';
import { getOrCreateGuestInvite } from '@/lib/sessions/guest-invite';

/**
 * The email side of the automation: the automation-mail Worker
 * (../automation-mail) calls these the way the WhatsApp Worker calls
 * routes/automation.ts. Same x-api-key auth (AUTOMATION_API_KEY), and the
 * same per-IP limit, which /automation sets in routes/automation.ts.
 *
 * List endpoints return ids only. Send endpoints take an id, build the email
 * here and send it with the "sessions" sender from Admin > Mail. Each send is
 * recorded in AuditLog under a key (action 'automation.email'; see sendOnce), and
 * a key already sent is not sent again, so a Workflow step that retries after
 * the email went out doesn't send it twice.
 *
 * Send endpoints answer 200 { sent, skipped?, reason? } for every outcome that
 * a retry can't change, and 5xx only when sending failed (the step retries).
 */

export const router = Router();

const ACTOR = 'automation';
const ACTION = 'automation.email';

const WINDOWS: Record<string, string> = { '60': 'in about 1 hour', '1440': 'tomorrow' };

function skipped(res: Response, reason: string) {
  return res.json({ sent: false, skipped: true, reason });
}

/**
 * Sends one email to each address, once per key. AuditLog is append-only, so
 * each attempt adds a row (ACTION) before sending and a failed attempt adds a
 * second one (FAILED); the key is taken while attempts outnumber failures.
 * Writing first means a retry arriving while (or after) the email goes out
 * skips it; a failed send frees the key and the error is passed on.
 */
const FAILED = 'automation.email.failed';

async function sendOnce(key: string, targetType: string, recipients: string[], content: EmailContent): Promise<'sent' | 'duplicate'> {
  const rows = await prisma.auditLog.groupBy({
    by: ['action'],
    where: { action: { in: [ACTION, FAILED] }, targetType, targetId: key },
    _count: { _all: true },
  });
  const count = (a: string) => rows.find((r) => r.action === a)?._count._all ?? 0;
  if (count(ACTION) > count(FAILED)) return 'duplicate';

  await prisma.auditLog.create({
    data: { actorUid: ACTOR, action: ACTION, targetType, targetId: key, after: { tag: content.tag, recipients: recipients.length } },
  });
  try {
    for (const to of recipients) await sendServiceEmail('sessions', to, content);
    return 'sent';
  } catch (e) {
    await prisma.auditLog.create({ data: { actorUid: ACTOR, action: FAILED, targetType, targetId: key, after: { tag: content.tag } } })
      .catch((err) => console.error(`[automation-email] could not record a failed send for ${content.tag}:`, err?.message));
    throw e;
  }
}

// ---- 01: daily schedule --------------------------------------------------------

// GET /api/automation/email/daily-schedule[?date=YYYY-MM-DD]
// The therapists with scheduled sessions on that IST day (default: today).
router.get('/automation/email/daily-schedule', handle(async (req, res) => {
  try {
    const denied = rejectUnlessAutomation(req);
    if (denied) return send(res, denied);
    const date = queryParams(req).get('date') ?? istDateString();
    if (!isValidDateString(date)) return res.status(400).json({ error: 'Give the date in YYYY-MM-DD format.' });

    const { start, end } = istRange(date);
    const rows = await prisma.session.findMany({
      where: { status: { in: ['SCHEDULED', 'ACTIVE'] }, scheduledAt: { gte: start, lt: end } },
      distinct: ['therapistId'],
      select: { therapistId: true },
    });
    const doctorIds = rows.map((r) => r.therapistId).filter(Boolean);
    return res.json({ date, count: doctorIds.length, doctorIds });
  } catch (error: any) {
    return send(res, errorResponse(error, 'automation email daily schedule list'));
  }
}));

// POST /api/automation/email/daily-schedule/:doctorId?date=YYYY-MM-DD
// Emails that therapist their sessions for the day, once per therapist and day.
router.post('/automation/email/daily-schedule/:doctorId', handle(async (req, res) => {
  try {
    const denied = rejectUnlessAutomation(req);
    if (denied) return send(res, denied);
    const date = queryParams(req).get('date') ?? istDateString();
    if (!isValidDateString(date)) return res.status(400).json({ error: 'Give the date in YYYY-MM-DD format.' });
    if (!mailConfigured()) return skipped(res, 'email is not set up on the server');

    const doctor = await therapistContact(req.params.doctorId);
    if (!doctor) return skipped(res, 'therapist not found');
    if (!doctor.email) return skipped(res, 'therapist has no email');
    const sessions = await getDoctorSessions(req.params.doctorId, date, date, ['SCHEDULED', 'ACTIVE']);
    if (!sessions.length) return skipped(res, 'no sessions that day');

    const content = dailyScheduleEmail({
      firstName: doctor.firstName,
      date: new Date(`${date}T06:30:00Z`), // midday IST, so the label is that day
      sessions: sessions.map((s) => ({ time: s.time, clientName: s.client.name })),
    });
    const r = await sendOnce(`daily:${req.params.doctorId}:${date}`, 'ProfileTherapist', [doctor.email], content);
    return r === 'sent' ? res.json({ sent: true }) : skipped(res, 'already sent');
  } catch (error: any) {
    return send(res, errorResponse(error, 'automation email daily schedule'));
  }
}));

// ---- 02: session reminders -----------------------------------------------------

// GET /api/automation/email/reminders?fromMinutes=60&toMinutes=75
// Scheduled sessions starting in that window (same rule as
// /api/automation/reminders, but not limited to clients with a phone number).
router.get('/automation/email/reminders', handle(async (req, res) => {
  try {
    const denied = rejectUnlessAutomation(req);
    if (denied) return send(res, denied);
    const params = queryParams(req);
    const from = Number(params.get('fromMinutes') ?? 60);
    const to = Number(params.get('toMinutes') ?? 75);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || to > 7 * 24 * 60) {
      return res.status(400).json({ error: 'fromMinutes and toMinutes must be whole numbers, 0 <= fromMinutes < toMinutes <= 10080.' });
    }
    const now = Date.now();
    const sessions = await prisma.session.findMany({
      where: { status: 'SCHEDULED', scheduledAt: { gt: new Date(now + from * 60_000), lte: new Date(now + to * 60_000) } },
      orderBy: { scheduledAt: 'asc' },
      select: { id: true },
    });
    return res.json({ fromMinutes: from, toMinutes: to, count: sessions.length, sessionIds: sessions.map((s) => s.id) });
  } catch (error: any) {
    return send(res, errorResponse(error, 'automation email reminders list'));
  }
}));

// POST /api/automation/email/reminders/:sessionId?window=60|1440
// Emails the client a reminder with their join link, once per session and window.
router.post('/automation/email/reminders/:sessionId', handle(async (req, res) => {
  try {
    const denied = rejectUnlessAutomation(req);
    if (denied) return send(res, denied);
    const window = queryParams(req).get('window') ?? '';
    const inLabel = WINDOWS[window];
    if (!inLabel) return res.status(400).json({ error: `window must be one of ${Object.keys(WINDOWS).join(', ')}.` });
    if (!mailConfigured()) return skipped(res, 'email is not set up on the server');

    const session = await prisma.session.findUnique({ where: { id: req.params.sessionId }, include: { client: true } });
    if (!session) return skipped(res, 'session not found');
    if (session.status !== 'SCHEDULED' || session.scheduledAt.getTime() <= Date.now()) return skipped(res, 'session is no longer upcoming');
    const recipients = await clientEmails(session.client);
    if (!recipients.length) return skipped(res, 'client has no email');

    const invite = await getOrCreateGuestInvite(session);
    const therapist = await therapistContact(session.therapistId).catch(() => null);
    const content = sessionReminderEmail({
      therapistName: therapist?.fullName ?? '',
      when: session.scheduledAt,
      inLabel,
      joinUrl: emailLink(`/join/${invite.token}`),
    });
    const r = await sendOnce(`reminder:${session.id}:${window}:${session.scheduledAt.toISOString()}`, 'Session', recipients, content);
    return r === 'sent' ? res.json({ sent: true }) : skipped(res, 'already sent');
  } catch (error: any) {
    return send(res, errorResponse(error, 'automation email reminder'));
  }
}));

// ---- 03: send session link -----------------------------------------------------

// POST /api/automation/email/sessions/:sessionId/join-link?runId=...
// Emails the client their join link. runId (the Workflow run) is the once-key:
// a retry of the same run doesn't send it again, a new run does.
router.post('/automation/email/sessions/:sessionId/join-link', handle(async (req, res) => {
  try {
    const denied = rejectUnlessAutomation(req);
    if (denied) return send(res, denied);
    const runId = queryParams(req).get('runId') ?? '';
    if (!runId || runId.length > 200) return res.status(400).json({ error: 'Give the runId.' });

    const session = await prisma.session.findUnique({ where: { id: req.params.sessionId }, include: { client: true } });
    if (!session) return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' });
    if (session.status === 'CANCELLED' || session.status === 'COMPLETED') {
      return res.status(409).json({ error: `This session is ${session.status.toLowerCase()}, so it has no join link.` });
    }
    if (!mailConfigured()) return skipped(res, 'email is not set up on the server');
    const recipients = await clientEmails(session.client);
    if (!recipients.length) return skipped(res, 'client has no email');

    const invite = await getOrCreateGuestInvite(session);
    const joinUrl = emailLink(`/join/${invite.token}`);
    if (!joinUrl) return skipped(res, 'APP_URL is not set, so there is no link to send');
    const therapist = await therapistContact(session.therapistId).catch(() => null);
    const content = sessionLinkEmail({ therapistName: therapist?.fullName ?? '', when: session.scheduledAt, joinUrl });
    const r = await sendOnce(`link:${session.id}:${runId}`, 'Session', recipients, content);
    return r === 'sent' ? res.json({ sent: true }) : skipped(res, 'already sent');
  } catch (error: any) {
    return send(res, errorResponse(error, 'automation email join link'));
  }
}));
