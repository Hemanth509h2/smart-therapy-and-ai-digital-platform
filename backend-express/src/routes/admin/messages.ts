import { Router } from 'express';
import { mailConfigured, pooledMailTransport, sendMail, type MailKind } from '@/lib/core/mail';
import { prisma, appDb } from '@/lib/core/db';
import { appUrl } from '@/lib/core/app-url';
import { unsubscribeConfigured, unsubscribeToken } from '@/lib/core/consent';
import { requireAdmin, requireRecentLogin } from '@/lib/http/apiAuth';
import { audit } from '@/lib/admin/audit';
import { errorResponse, logError } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';
import { getSetting, SETTING_DEFAULTS } from '@/lib/core/settings';
import { renderEmail } from '@/lib/email/layout';
import type { Role } from '@prisma/client';
import { rejectIfLimited } from '@/lib/http/rateLimit';
import { broadcastEmail, systemAlertEmail } from '@/lib/email/templates';
import { queueMany, type QueuedMail } from '@/lib/email/queue';

export const router = Router();

// ---- /api/admin/messages/broadcast ---------------------------------------------


// The only marketing-type email STAAD sends, so it goes only to therapists
// who opted in to product updates (ProfileTherapist.marketingOptIn), never to
// clients. Guest / placeholder accounts use *.local addresses and are skipped.
async function optedInRecipients() {
  const optedIn = await appDb.profileTherapist.findMany({ where: { marketingOptIn: true }, select: { userId: true } });
  if (!optedIn.length) return [];
  return prisma.user.findMany({
    where: {
      id: { in: optedIn.map((t) => t.userId) },
      status: 'ACTIVE',
      role: 'THERAPIST',
      NOT: { email: { endsWith: '.local' } },
    },
    select: { id: true, email: true },
  });
}

// POST /api/admin/messages/broadcast { subject, body, dryRun? }
// Emails an announcement to every active therapist who opted in to marketing
// emails, one message per recipient, each with its own unsubscribe link and
// List-Unsubscribe (one-click) headers. dryRun returns the recipient count
// without sending.
router.post('/admin/messages/broadcast', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'support');
    if (!auth.ok) return send(res, auth.response);

    const body = req.body;
    const subject = typeof body.subject === 'string' ? body.subject.trim().slice(0, 200) : '';
    const text = typeof body.body === 'string' ? body.body.trim().slice(0, 20_000) : '';
    const dryRun = body.dryRun === true;

    if (dryRun) {
      const recipients = (await optedInRecipients()).length;
      return res.json({ dryRun: true, audience: 'opted-in-therapists', recipients });
    }

    if (!subject || !text) return res.status(400).json({ error: 'Enter a subject and a message.' });
    const stepUp = requireRecentLogin(auth);
    if (stepUp) return send(res, stepUp);
    // Counted only for real sends: a preview (dryRun) or a rejected form doesn't use one up.
    if (await rejectIfLimited(res, { name: 'admin-broadcast', limit: 5, windowMs: 60 * 60 * 1000 }, auth.uid, 'Several broadcasts were sent in the last hour. Wait before sending another.')) return;

    if (!mailConfigured()) return res.status(503).json({ error: "Email isn't set up on the server yet, so nothing was sent. Ask whoever manages hosting to set it up." });
    if (!unsubscribeConfigured()) {
      return res.status(503).json({ error: "Unsubscribe links can't be signed because UNSUBSCRIBE_SECRET isn't set on the server, so nothing was sent." });
    }
    const recipients = await optedInRecipients();
    const site = appUrl(req);
    // One-click unsubscribe (RFC 8058) is POSTed by the mail provider straight
    // to this API, so it uses this server's own address.
    const api = `${req.protocol}://${req.get('host')}`;

    const mails = recipients.map((r) => {
      const qs = `u=${encodeURIComponent(r.id)}&t=${unsubscribeToken(r.id)}`;
      const pageUrl = `${site}/unsubscribe?${qs}`;
      const oneClickUrl = `${api}/api/unsubscribe?${qs}`;
      return {
        to: r.email,
        tag: 'admin.broadcast',
        ...broadcastEmail({ subject, text, unsubscribeUrl: pageUrl }),
        headers: {
          'List-Unsubscribe': `<${oneClickUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      };
    });
    const { sent, failures, queued } = await queueOrSend('marketing', mails, 'Broadcast');

    await audit(req, auth, 'broadcast.send', { type: 'Broadcast' }, {
      after: { audience: 'opted-in-therapists', subject, recipients: recipients.length, sent, failed: failures.length, queued },
    });
    return res.json({ ok: failures.length === 0, audience: 'opted-in-therapists', recipients: recipients.length, sent, queued, failures: summarize(failures) });
  } catch (e: any) {
    return send(res, errorResponse(e, 'POST /api/admin/messages/broadcast failed', "We couldn't send the broadcast. Please try again."));
  }
}));

// ---- /api/admin/messages/system-alert ------------------------------------------

// A service notice (outage, maintenance, security or policy change). Unlike the
// announcement it isn't marketing, so it goes to users whether or not they
// opted in to product updates, and has no unsubscribe link. audience
// "everyone" is every active user; "selected" only the users the admin picked
// (userIds). Admin accounts and guest / placeholder (*.local) addresses are
// always skipped.
type AlertAudience = 'everyone' | 'selected';
const ALERT_AUDIENCES: AlertAudience[] = ['everyone', 'selected'];
const MAX_SELECTED = 500;

const activeUsers = {
  role: { in: ['THERAPIST', 'CLIENT'] as Role[] },
  status: 'ACTIVE' as const,
  NOT: { email: { endsWith: '.local' } },
};

// GET /api/admin/messages/recipients?q= — the users a system alert can go to,
// for the "Specific users" list (optionally filtered by name or email). Client
// accounts come back with their email only (their names are PHI).
router.get('/admin/messages/recipients', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'support');
    if (!auth.ok) return send(res, auth.response);

    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase().slice(0, 254) : '';
    const users = await prisma.user.findMany({ where: activeUsers, select: { id: true, email: true, role: true }, take: 2000 });
    const therapistIds = users.filter((u) => u.role === 'THERAPIST').map((u) => u.id);
    const names = therapistIds.length
      ? await appDb.profileTherapist.findMany({ where: { userId: { in: therapistIds } }, select: { userId: true, firstName: true, lastName: true } })
      : [];
    const nameOf = new Map(names.map((n) => [n.userId, `${n.firstName ?? ''} ${n.lastName ?? ''}`.trim()]));
    const people = users
      .map((u) => ({ id: u.id, email: u.email, name: nameOf.get(u.id) || null }))
      .filter((p) => !q || p.email.toLowerCase().includes(q) || (p.name ?? '').toLowerCase().includes(q))
      .sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email));
    return res.json({ people });
  } catch (e: any) {
    return send(res, errorResponse(e, 'GET /api/admin/messages/recipients failed', "We couldn't load the user list. Please try again."));
  }
}));

// POST /api/admin/messages/system-alert { audience, userIds?, subject, body, dryRun? }
// dryRun returns how many users 'everyone' would reach, without sending.
router.post('/admin/messages/system-alert', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'support');
    if (!auth.ok) return send(res, auth.response);

    const body = req.body;
    if (body.dryRun === true) {
      return res.json({ dryRun: true, counts: { everyone: await prisma.user.count({ where: activeUsers }) } });
    }

    const audience = body.audience as AlertAudience;
    if (!ALERT_AUDIENCES.includes(audience)) return res.status(400).json({ error: 'Choose who should get the alert.' });
    const userIds: string[] = Array.isArray(body.userIds) ? [...new Set<string>(body.userIds.filter((id: unknown) => typeof id === 'string'))] : [];
    if (audience === 'selected' && !userIds.length) return res.status(400).json({ error: 'Pick at least one user to send the alert to.' });
    if (userIds.length > MAX_SELECTED) return res.status(400).json({ error: `Pick at most ${MAX_SELECTED} users, or send to all users instead.` });
    const subject = typeof body.subject === 'string' ? body.subject.trim().slice(0, 200) : '';
    const text = typeof body.body === 'string' ? body.body.trim().slice(0, 20_000) : '';
    if (!subject || !text) return res.status(400).json({ error: 'Enter a subject and a message.' });
    const stepUp = requireRecentLogin(auth);
    if (stepUp) return send(res, stepUp);
    // Counted only for real sends: a preview (dryRun) or a rejected form doesn't use one up.
    if (await rejectIfLimited(res, { name: 'admin-system-alert', limit: 10, windowMs: 60 * 60 * 1000 }, auth.uid, 'Several alerts were sent in the last hour. Wait before sending another.')) return;

    if (!mailConfigured()) return res.status(503).json({ error: "Email isn't set up on the server yet, so nothing was sent. Ask whoever manages hosting to set it up." });

    const supportEmail = String(await getSetting('support.email').catch(() => '')) || SETTING_DEFAULTS['support.email'];
    const message = renderEmail(systemAlertEmail({ subject, text }), supportEmail);

    const recipients = await prisma.user.findMany({
      where: { ...activeUsers, ...(audience === 'selected' ? { id: { in: userIds } } : {}) },
      select: { id: true, email: true },
    });
    if (!recipients.length) return res.status(400).json({ error: 'None of the chosen users can receive email (inactive or removed accounts), so nothing was sent.' });
    const { sent, failures, queued } = await queueOrSend('system', recipients.map((r) => ({
      to: r.email, tag: 'admin.system-alert', subject: message.subject, html: message.html, text: message.text,
    })), 'System alert');

    await audit(req, auth, 'system-alert.send', { type: 'SystemAlert' }, {
      after: { audience, subject, recipients: recipients.length, sent, failed: failures.length, queued, ...(audience === 'selected' ? { userIds: recipients.map((r) => r.id) } : {}) },
    });
    return res.json({ ok: failures.length === 0, audience, recipients: recipients.length, sent, queued, failures: summarize(failures) });
  } catch (e: any) {
    return send(res, errorResponse(e, 'POST /api/admin/messages/system-alert failed', "We couldn't send the system alert. Please try again."));
  }
}));

// ---- helpers --------------------------------------------------------------------

/**
 * Puts one email per recipient on the mail queue (lib/email/queue.ts), lowest
 * priority for marketing, so the request only inserts rows and the emails go
 * out over the next drains without holding up anyone's receipts or codes.
 * `sent` then counts queued emails. If the queue can't be written (table not
 * created yet), sends directly as before, over one pooled connection.
 */
async function queueOrSend(kind: MailKind, mails: QueuedMail[], label: string) {
  try {
    const n = await queueMany(kind, mails);
    return { sent: n, failures: [] as string[], queued: true };
  } catch (e) {
    logError(`${label}: mail queue unavailable, sending directly`, e);
  }
  const transporter = pooledMailTransport();
  try {
    const { sent, failures } = await sendEach(mails, label, (m) =>
      sendMail(kind, { to: m.to, subject: m.subject, html: m.html, text: m.text, ...(m.headers ? { headers: m.headers } : {}) }, transporter).then(() => {}),
    );
    return { sent, failures, queued: false };
  } finally {
    transporter.close();
  }
}

/**
 * Sends to each recipient, a few at a time over the pooled connection (one at
 * a time would not fit a large audience in a request). A failed email never
 * stops the rest; the error is logged without the address.
 */
async function sendEach<R>(recipients: R[], label: string, sendOne: (r: R) => Promise<void>, concurrency = 5) {
  let sent = 0;
  let next = 0;
  const failures: string[] = [];
  const worker = async () => {
    while (next < recipients.length) {
      const r = recipients[next++];
      try {
        await sendOne(r);
        sent++;
      } catch (e: any) {
        console.error(`${label} email failed:`, e?.code || e?.responseCode || 'send failed');
        failures.push(e?.message || 'send failed');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, recipients.length) }, worker));
  return { sent, failures };
}

/** Collapses identical errors so the admin sees each problem once. */
function summarize(failures: string[]) {
  return [...new Set(failures)].map((m) => `${failures.filter((f) => f === m).length}× ${m}`);
}
