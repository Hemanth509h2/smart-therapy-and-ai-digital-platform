import { Router, type Request } from 'express';
import { prisma, appDb } from '@/lib/core/db';
import { sessionTherapistStatus, therapistIdForUser, withTherapists } from '@/lib/core/links';
import { requireActivePlan } from '@/lib/billing/subscriptions';
import { requirePlanQuota } from '@/lib/billing/planLimits';
import { requireAuth } from '@/lib/http/apiAuth';
import { errorResponse, logError, notYourProfile } from '@/lib/http/apiError';
import { clientOfTherapist, sessionRoleFor } from '@/lib/core/ownership';
import { isIsoDate, optStr, reqStr } from '@/lib/http/validate';
import { adminOverride } from '@/lib/http/adminAccess';
import { provisionSessionDocs, markSessionEnded, revokeSessionUid } from '@/lib/sessions/session-provisioning';
import { getOrCreateGuestInvite } from '@/lib/sessions/guest-invite';
import { checkAIConsent } from '@/lib/sessions/transcript-store';
import { removeParticipantByUid } from '@/lib/sessions/livekit-room';
import { getLobbyEntry, isLobbyEntryGone, listLobby, markLobbyLeft, setLobbyStatus, touchLobbyEntry } from '@/lib/sessions/lobby';
import { RoomServiceClient } from 'livekit-server-sdk';
import { isTranslationLanguage } from '@/lib/sessions/translationLanguages';
import { handle, queryParams, send } from '@/lib/http/reply';
import { deliver, notify, sendServiceEmail } from '@/lib/email/notify';
import { clientSessionEmail, sessionLinkEmail, therapistSessionEmail, type SessionChange } from '@/lib/email/templates';
import { mailConfigured } from '@/lib/core/mail';
import { hitShared, rejectIfLimited } from '@/lib/http/rateLimit';
import { clientEmails, therapistContact } from '@/lib/email/recipients';
import type { ProfileClient, Session } from '@prisma/client';
import { emailLink } from '@/lib/email/format';
import { currentRequestId } from '@/lib/http/requestId';

/**
 * Session emails: the therapist's confirmation, and the same news to the
 * client's email (the parent / guardian address the therapist entered, or the
 * client's own login). Names and times only, never clinical details.
 *
 * Booked and rescheduled client emails carry the client's join link: the same
 * link the therapist's "Copy link" and the n8n flow use. getOrCreateGuestInvite
 * reuses the client's existing valid link and only creates one when there is
 * none, so emailing it changes nothing the therapist wouldn't. Without
 * APP_URL (or if the lookup fails) the email falls back to "your therapist
 * will send you the link".
 */
async function sessionEmails(
  change: SessionChange,
  s: Session & { client: ProfileClient },
  previous?: Date | null
) {
  const [therapist, toClient] = await Promise.all([
    therapistContact(s.therapistId).catch(() => null),
    clientEmails(s.client).catch(() => [] as string[]),
  ]);
  let joinUrl: string | null = null;
  if (change !== 'cancelled' && toClient.length > 0 && emailLink('/')) {
    joinUrl = await getOrCreateGuestInvite(s)
      .then((invite) => emailLink(`/join/${invite.token}`))
      .catch((e) => {
        logError('Session email join link', e);
        return null;
      });
  }
  await deliver([
    notify('sessions', therapist?.email, therapistSessionEmail({
      change, firstName: therapist?.firstName, clientFirstName: s.client.firstName, when: s.scheduledAt, previous,
      clientLinkSent: Boolean(joinUrl),
    })),
    ...toClient.map((to) => notify('sessions', to, clientSessionEmail({
      change, therapistName: therapist?.fullName ?? '', when: s.scheduledAt, previous, joinUrl,
    }))),
  ]);
}

export const router = Router();

// ---- /api/sessions -------------------------------------------------------------

// Creating a session: the caller must own the therapist profile. Otherwise
// only an admin with people.write may create one on the professional's
// behalf, and that is recorded in the admin audit log.
async function mayCreateFor(req: Request, auth: { uid: string; email: string | null }, therapistId: string) {
  const therapist = await appDb.profileTherapist.findUnique({ where: { id: therapistId }, select: { userId: true } });
  if (therapist?.userId === auth.uid) return true;
  return adminOverride(req, auth, 'people.write', 'session.create_for_therapist', { type: 'ProfileTherapist', id: therapistId });
}


router.get('/sessions', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);

    const searchParams = queryParams(req);
    const therapistId = searchParams.get('therapistId');
    const clientId = searchParams.get('clientId');

    if (therapistId) {
      const owner = await appDb.profileTherapist.findUnique({ where: { id: therapistId }, select: { userId: true } });
      if (!owner || owner.userId !== auth.uid) {
        return send(res, notYourProfile('these sessions'));
      }
      // Note count + report presence let the UI flag completed sessions whose
      // documentation is still outstanding ("Notes pending").
      const sessions = await prisma.session.findMany({
        where: { therapistId },
        include: {
          client: true,
          report: { select: { id: true } },
          _count: { select: { notes: true } },
        },
        orderBy: { scheduledAt: 'desc' },
      });
      return res.json({ sessions });
    }

    if (clientId) {
      const client = await prisma.profileClient.findUnique({
        where: { id: clientId },
        select: { userId: true, therapistId: true },
      });
      if (
        !client ||
        (client.userId !== auth.uid &&
          (!client.therapistId || client.therapistId !== (await therapistIdForUser(auth.uid))))
      ) {
        return send(res, notYourProfile("this client's sessions"));
      }
      const sessions = await prisma.session.findMany({
        where: { clientId },
        orderBy: { scheduledAt: 'desc' },
      });
      // Clients see this list: names only, not the whole therapist profile.
      return res.json({ sessions: await withTherapists(sessions, { firstName: true, lastName: true }) });
    }

    return res.status(400).json({ error: 'Choose whose sessions to show.' });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Sessions GET error'));
  }
}));

router.post('/sessions', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'session-create', limit: 60, windowMs: 60 * 60 * 1000 }, auth.uid, "You've created a lot of sessions in the last hour. Wait a while and try again.")) return;

    const { clientId, scheduledAt, booking } = req.body;
    const therapistId = reqStr(req.body.therapistId, 'The therapist profile', 100);
    optStr(clientId, 'The client', 128);
    if (booking !== undefined && booking !== null && typeof booking !== 'boolean') {
      return res.status(400).json({ error: 'booking must be true or false.' });
    }
    if (!(await mayCreateFor(req, auth, therapistId))) {
      return send(res, notYourProfile('this therapist profile'));
    }
    if (!isIsoDate(scheduledAt)) {
      return res.status(400).json({ error: 'Choose a valid date and time for the session.' });
    }
    const noPlan = await requireActivePlan({ therapistId }, booking ? 'book a session' : 'start a session');
    if (noPlan) return send(res, noPlan);
    // Hard limit: no new session past this month's allowance (lib/billing/planLimits.ts).
    const overQuota = await requirePlanQuota(therapistId, 'sessions');
    if (overQuota) return send(res, overQuota);

    // If clientId is a userId (firebase UID), look up the profile ID
    if (typeof clientId !== 'string' || !clientId) {
      return res.status(400).json({ error: 'Choose a client for this session.' });
    }
    let finalClientId = clientId;
    if (!clientId.includes('-')) {
      const clientProfile = await prisma.profileClient.findUnique({
        where: { userId: clientId },
      });
      if (clientProfile) {
        finalClientId = clientProfile.id;
      } else {
        return res.status(404).json({ error: "We couldn't find that client. They may have been removed." });
      }
    }
    // Only this therapist's own clients: otherwise a session would link a
    // stranger's client to this therapist and expose its record.
    if (!(await clientOfTherapist(therapistId, finalClientId))) {
      return res.status(404).json({ error: "We couldn't find that client. They may have been removed." });
    }

    const created = await prisma.session.create({
      data: {
        therapistId,
        clientId: finalClientId,
        scheduledAt: new Date(scheduledAt),
        status: 'SCHEDULED',
      },
      include: {
        client: true,
      },
    });
    const [session] = await withTherapists([created]);

    // Booked for later: confirm by email. "Start a session now" sends nothing;
    // the therapist shares the link straight away.
    if (booking) await sessionEmails('scheduled', created);

    return res.json({ session });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Session creation error'));
  }
}));

// ---- /api/sessions/:sessionId --------------------------------------------------

// GET /api/sessions/[sessionId] — fetch a single session (with client + therapist).
// Readable by the session's therapist, its client and admitted guests; anyone
// else gets the same 404 as a missing session, so ids cannot be probed. Only
// the therapist gets the full client record; the others get the names shown
// on the "session ended" screen.
router.get('/sessions/:sessionId', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);

    const found = await prisma.session.findUnique({
      where: { id: req.params.sessionId },
      include: { client: true },
    });
    const role = found ? await sessionRoleFor(auth.uid, found) : null;
    if (!found || !role) {
      return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' });
    }
    const [withTherapist] = await withTherapists([found]);
    const session =
      role === 'therapist'
        ? withTherapist
        : {
            ...withTherapist,
            client: { firstName: found.client.firstName, lastName: found.client.lastName },
            therapist: withTherapist.therapist
              ? { firstName: withTherapist.therapist.firstName, lastName: withTherapist.therapist.lastName }
              : null,
          };
    return res.json({ session });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Session GET error'));
  }
}));

// PATCH /api/sessions/[sessionId] — transition a session's lifecycle status.
// Body: { action: 'start' | 'end' }
//   - 'start': SCHEDULED -> ACTIVE, records startedAt (no-op if already started/ended)
//   - 'end':   -> COMPLETED, records endedAt (and startedAt if it was never set).
// Idempotent: ending an already-completed session preserves the original endedAt.
// The therapist may do everything; the client and admitted guests may only
// 'start' (join, which re-provisions the room). Anyone else gets a 404.
router.patch('/sessions/:sessionId', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);

    const { action, scheduledAt } = (req.body ?? {}) as { action?: string; scheduledAt?: string };
    // Browsers silently drop the body of PATCH requests sent with
    // `keepalive: true` (e.g. the end-call handler). Accept action/scheduledAt
    // from the query string as a fallback so those calls still work.
    const queryAction = queryParams(req).get('action') ?? undefined;
    const queryScheduledAt = queryParams(req).get('scheduledAt') ?? undefined;
    const finalAction = action ?? queryAction;
    const finalScheduledAt = scheduledAt ?? queryScheduledAt;
    if (typeof finalAction !== 'string' || !['start', 'end', 'cancel', 'reschedule'].includes(finalAction)) {
      return res.status(400).json({ error: "We couldn't tell what to do with this session. Refresh the page and try again." });
    }
    if (finalScheduledAt !== undefined && finalScheduledAt !== null && !isIsoDate(finalScheduledAt)) {
      return res.status(400).json({ error: 'Choose a valid new date and time for the session.' });
    }

    const existing = await prisma.session.findUnique({
      where: { id: req.params.sessionId },
    });
    const role = existing ? await sessionRoleFor(auth.uid, existing) : null;
    if (!existing || !role) {
      return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' });
    }
    if (role !== 'therapist' && finalAction !== 'start') {
      return res.status(403).json({ error: 'Only the therapist can change this session.' });
    }

    // No plan: no new or rescheduled sessions. Cancelling and ending stay open
    // so existing bookings can be wound down, and a call already live can be
    // rejoined.
    if (finalAction === 'reschedule' || (finalAction === 'start' && existing.status !== 'ACTIVE')) {
      const noPlan = await requireActivePlan(
        { therapistId: existing.therapistId },
        finalAction === 'reschedule' ? 'reschedule a session' : 'start a session'
      );
      if (noPlan) return send(res, noPlan);
    }

    const now = new Date();
    let data: Record<string, unknown> | null = null;

    // Scheduling actions only touch Postgres — the live room isn't involved, so
    // they return before Firestore provisioning.
    //   - 'cancel':     SCHEDULED -> CANCELLED
    //   - 'reschedule': SCHEDULED/CANCELLED -> SCHEDULED at the new `scheduledAt`
    if (finalAction === 'cancel' || finalAction === 'reschedule') {
      if (finalAction === 'cancel' && existing.status !== 'SCHEDULED') {
        return res.status(409).json({ error: 'This session has already started, ended or been cancelled, so it can no longer be cancelled.' });
      }
      if (finalAction === 'reschedule') {
        if (existing.status !== 'SCHEDULED' && existing.status !== 'CANCELLED') {
          return res.status(409).json({ error: 'This session has already started or ended, so it can no longer be rescheduled.' });
        }
        if (!finalScheduledAt || Number.isNaN(new Date(finalScheduledAt).getTime())) {
          return res.status(400).json({ error: 'Choose a valid new date and time for the session.' });
        }
      }
      const updated = await prisma.session.update({
        where: { id: req.params.sessionId },
        data:
          finalAction === 'cancel'
            ? { status: 'CANCELLED' }
            : { status: 'SCHEDULED', scheduledAt: new Date(finalScheduledAt as string) },
        include: { client: true },
      });
      const [session] = await withTherapists([updated]);
      if (finalAction === 'cancel') {
        await sessionEmails('cancelled', updated);
      } else if (existing.scheduledAt.getTime() !== updated.scheduledAt.getTime() || existing.status === 'CANCELLED') {
        await sessionEmails(existing.status === 'CANCELLED' ? 'scheduled' : 'rescheduled', updated,
          existing.status === 'CANCELLED' ? null : existing.scheduledAt);
      }
      return res.json({ session });
    }

    // Mirror session entitlement into Firestore before anything else. The
    // security rules authorise every session-scoped read/write against
    // `liveSessions/{id}.allowedUids`, and only the server may write it, so
    // this must succeed before either participant can touch the room.
    //
    // Runs on 'start' and 'end' alike, and is idempotent: 'start' is a no-op in
    // Prisma once a session is already ACTIVE, but a rejoin still needs the
    // documents to exist and the entitlement to be current.
    if (finalAction === 'start' || finalAction === 'end') {
      try {
        await provisionSessionDocs(req.params.sessionId, {
          reopen: finalAction === 'start' && existing.status !== 'COMPLETED' && existing.status !== 'CANCELLED',
        });
      } catch (e) {
        logError('Session provisioning failed', e);
        // Surfaced on 'start', not swallowed: without provisioning the
        // participants will be locked out of their own session by the rules.
        // 'end' carries on: completing the session and expiring the patient's
        // link must not depend on Firestore being reachable.
        if (finalAction === 'start') {
          return res.status(500).json({ error: "We couldn't open the session room. Please try again in a moment." });
        }
      }
    }

    if (finalAction === 'start') {
      // Only promote a session that hasn't started or ended yet.
      if (existing.status === 'SCHEDULED') {
        data = {
          status: 'ACTIVE',
          startedAt: existing.startedAt ?? now,
        };
      }
    } else if (finalAction === 'end') {
      // Mark complete; keep the first endedAt if it was already set.
      data = {
        status: 'COMPLETED',
        startedAt: existing.startedAt ?? now,
        endedAt: existing.endedAt ?? now,
      };
    } else {
      return res.status(400).json({ error: "We couldn't tell what to do with this session. Refresh the page and try again." });
    }

    // Nothing to change (e.g. 'start' on an already active/completed session).
    if (!data) {
      return res.json({ session: existing });
    }

    const [session] = await withTherapists([
      await prisma.session.update({
        where: { id: req.params.sessionId },
        data,
        include: { client: true },
      }),
    ]);

    // When the therapist ends the call, expire this session's link so it can
    // never be used to rejoin, and flag the room as ended so the other
    // participant's screen exits too. Links of the client's other sessions
    // stay valid; old links without a session id still go by the pair.
    if (finalAction === 'end') {
      await prisma.invite
        .updateMany({
          where: {
            status: 'CLAIMED',
            OR: [
              { sessionId: existing.id },
              { sessionId: null, therapistId: existing.therapistId, claimedClientId: existing.clientId },
            ],
          },
          data: { status: 'EXPIRED', expiresAt: now },
        })
        .catch((e) => logError('Invite expiry on session end failed', e));

      if (existing.status !== 'COMPLETED') {
        await markSessionEnded(req.params.sessionId);
      }
    }

    return res.json({ session });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Session PATCH error'));
  }
}));

// ---- /api/sessions/:sessionId/guest-link ---------------------------------------

// POST /api/sessions/[sessionId]/guest-link — create (or reuse) a patient
// join link for an already-created session ("Start a new session"). The
// invite is marked CLAIMED with claimedClientId = session.clientId, so opening
// the link lands the patient in THIS session's room (no new session is
// created on join). The therapist shares it themselves (Copy or WhatsApp).
router.post('/sessions/:sessionId/guest-link', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);

    const [session, therapistId] = await Promise.all([
      prisma.session.findUnique({ where: { id: req.params.sessionId } }),
      therapistIdForUser(auth.uid),
    ]);
    if (!session) {
      return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' });
    }
    if (session.therapistId !== therapistId) {
      return send(res, notYourProfile('this session'));
    }
    const noPlan = await requireActivePlan({ therapistId: session.therapistId }, 'send a session link');
    if (noPlan) return send(res, noPlan);

    const invite = await getOrCreateGuestInvite(session);

    return res.json({ token: invite.token });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Guest link error'));
  }
}));

// POST /api/sessions/[sessionId]/email-link — emails the client's join link
// (the same one guest-link returns) to the client's email on file: the
// address the therapist entered, plus their own login email if they have one.
// The server builds the link and picks the recipients, so this can only ever
// send this session's link to this client.
const EMAIL_LINK_LIMIT = { name: 'session-email-link', limit: 5, windowMs: 10 * 60 * 1000 };
const EMAIL_LINK_DAILY = { name: 'session-email-link-user', limit: 100, windowMs: 24 * 60 * 60 * 1000 };

router.post('/sessions/:sessionId/email-link', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);

    const [session, therapistId] = await Promise.all([
      prisma.session.findUnique({ where: { id: req.params.sessionId }, include: { client: true } }),
      therapistIdForUser(auth.uid),
    ]);
    if (!session) {
      return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' });
    }
    if (session.therapistId !== therapistId) {
      return send(res, notYourProfile('this session'));
    }
    if (session.status === 'COMPLETED' || session.status === 'CANCELLED') {
      return res.status(409).json({ error: 'This session has ended, so its link no longer works. Start a new session instead.' });
    }
    const noPlan = await requireActivePlan({ therapistId: session.therapistId }, 'send a session link');
    if (noPlan) return send(res, noPlan);

    if (!mailConfigured()) {
      return res.status(503).json({ error: 'Email is not set up on this server yet. Copy the link or send it on WhatsApp instead.' });
    }
    const recipients = await clientEmails(session.client);
    if (!recipients.length) {
      return res.status(400).json({ error: "This client has no email address. Add one with Edit on the client's page, or send the link on WhatsApp." });
    }
    if ((await hitShared(EMAIL_LINK_LIMIT, session.id)).limited) {
      return res.status(429).json({ error: 'The link was emailed several times just now. Wait a few minutes before sending it again.', code: 'RATE_LIMITED' });
    }
    // Across all of a therapist's sessions, so new sessions can't be used to send more.
    if (await rejectIfLimited(res, EMAIL_LINK_DAILY, auth.uid, "You've emailed a lot of session links today. Copy the link or send it on WhatsApp instead.")) return;

    const invite = await getOrCreateGuestInvite(session);
    const joinUrl = emailLink(`/join/${invite.token}`);
    if (!joinUrl) {
      return res.status(503).json({ error: "The app's address (APP_URL) is not set on this server, so the email can't include the link. Copy the link instead." });
    }
    const therapist = await therapistContact(session.therapistId).catch(() => null);
    const content = sessionLinkEmail({ therapistName: therapist?.fullName ?? '', when: session.scheduledAt, joinUrl });
    for (const to of recipients) await sendServiceEmail('sessions', to, content);

    return res.json({ sentTo: recipients });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Session link email error'));
  }
}));

// POST /api/sessions/[sessionId]/feedback — the therapist rates the session in
// the dialog shown after they end a call (the admin "Bugs & feedback" page):
//   { rating: 1-5, callQuality?: 'GOOD' | 'SOME_ISSUES' | 'POOR', comment? }
// One answer per session; sending again replaces it.
const CALL_QUALITY = ['GOOD', 'SOME_ISSUES', 'POOR'];

router.post('/sessions/:sessionId/feedback', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);

    const session = await prisma.session.findUnique({
      where: { id: req.params.sessionId },
      select: { id: true, therapistId: true, clientId: true },
    });
    if (!session) {
      return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' });
    }
    const role = await sessionRoleFor(auth.uid, session);
    if (role !== 'therapist') {
      return res.status(403).json({ error: 'Only the therapist who ran this session can leave feedback on it.' });
    }

    const body = req.body ?? {};
    const rating = Number(body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Choose a rating from 1 to 5 stars.' });
    }
    const callQuality = typeof body.callQuality === 'string' && CALL_QUALITY.includes(body.callQuality) ? body.callQuality : null;
    const comment = typeof body.comment === 'string' && body.comment.trim() ? body.comment.trim().slice(0, 2000) : null;

    const data = { role, rating, callQuality, comment };
    await prisma.sessionFeedback.upsert({
      where: { sessionId_uid: { sessionId: session.id, uid: auth.uid } },
      update: data,
      create: { sessionId: session.id, uid: auth.uid, ...data },
    });
    return res.json({ ok: true });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Session feedback error'));
  }
}));

// ---- /api/sessions/:sessionId/lobby --------------------------------------------

// Waiting room for invite-link guests (see lib/sessions/lobby.ts).
//   POST  — guest knocks (polled every few seconds); returns their status
//   DELETE — guest's page is closing; hides them from the therapist until it
//           knocks again
//   GET   — therapist lists who is waiting and who is in the call
//   PATCH — therapist admits, denies or removes one guest:
//           { uid, action: 'admit' | 'deny' | 'remove' }
//           'remove' takes an admitted guest out of the call: off the LiveKit
//           room, out of allowedUids, and no new video token. Opening the
//           invite link again puts them back in the waiting room.

type Params = { params: { sessionId: string } };

router.post('/sessions/:sessionId/lobby', handle(async (req, res) => {
  // Enable temporarily with LOBBY_TIMING=true in the Worker environment when
  // investigating CPU-limit failures. Checkpoints intentionally omit user and
  // session data; their last emitted stage narrows down where execution stops.
  const timingEnabled = process.env.LOBBY_TIMING === 'true';
  const startedAt = Date.now();
  let timingStage = 'auth';
  const checkpoint = (stage: string) => {
    timingStage = stage;
    if (timingEnabled) {
      console.log(`[lobby timing] rid=${currentRequestId() ?? 'unknown'} stage=${stage} elapsedMs=${Date.now() - startedAt}`);
    }
  };
  try {
    const auth = await requireAuth(req);
    checkpoint('auth-complete');
    if (!auth.ok) return send(res, auth.response);

    const session = await prisma.session.findUnique({
      where: { id: req.params.sessionId },
      select: { status: true, therapistId: true },
    });
    checkpoint('session-read');
    if (!session) return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' });

    // Only a uid that came through this session's invite link has an entry.
    const entry = await getLobbyEntry(req.params.sessionId, auth.uid);
    checkpoint('lobby-entry-read');
    if (!entry) return res.status(403).json({ error: "You haven't been invited to this session. Open the invite link your therapist sent you." });

    if (session.status === 'COMPLETED' || session.status === 'CANCELLED') {
      return res.json({ status: 'ended' });
    }
    // Admitted guests keep polling too (to learn if they were removed), which
    // is what keeps them listed under "In the call" for the therapist.
    if (entry.status === 'waiting' || entry.status === 'admitted') await touchLobbyEntry(req.params.sessionId, entry);
    checkpoint('lobby-touch-complete');

    const therapist = await appDb.profileTherapist.findUnique({
      where: { id: session.therapistId },
      select: { firstName: true, lastName: true },
    });
    checkpoint('therapist-read');
    return res.json({
      status: entry.status,
      therapistName: therapist ? `${therapist.firstName} ${therapist.lastName}`.trim() : '',
    });
  } catch (error) {
    if (timingEnabled) {
      console.error(`[lobby timing] rid=${currentRequestId() ?? 'unknown'} failedAt=${timingStage} elapsedMs=${Date.now() - startedAt}`);
    }
    return send(res, errorResponse(error, '[lobby knock]'));
  }
}));

router.delete('/sessions/:sessionId/lobby', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    // Only ever the caller's own entry.
    const entry = await getLobbyEntry(req.params.sessionId, auth.uid);
    if (entry) await markLobbyLeft(req.params.sessionId, auth.uid);
    return res.json({ ok: true });
  } catch (error) {
    return send(res, errorResponse(error, '[lobby leave]'));
  }
}));

router.get('/sessions/:sessionId/lobby', handle(async (req, res) => {
  try {
    const owner = await requireSessionTherapist(req, req.params.sessionId);
    if (!owner.ok) return send(res, owner.response);
    return res.json(await listLobby(req.params.sessionId));
  } catch (error) {
    return send(res, errorResponse(error, '[lobby list]'));
  }
}));

router.patch('/sessions/:sessionId/lobby', handle(async (req, res) => {
  try {
    const owner = await requireSessionTherapist(req, req.params.sessionId);
    if (!owner.ok) return send(res, owner.response);

    const { uid, action } = req.body;
    if (typeof uid !== 'string' || !uid || uid.length > 200 || !['admit', 'deny', 'remove'].includes(action)) {
      return res.status(400).json({ error: "We couldn't tell what to do with this person. Refresh the page and try again." });
    }
    const entry = await getLobbyEntry(req.params.sessionId, uid);
    if (!entry) return res.status(404).json({ error: 'That person is no longer in the waiting room.' });

    if (action === 'admit') {
      // They left while the therapist's list still showed them.
      if (entry.status === 'waiting' && isLobbyEntryGone(entry)) {
        return res.status(409).json({ error: `${entry.name} has left the waiting room. They will appear again if they come back.` });
      }
      // Grant Firestore access first, so the guest's room page can read the
      // session as soon as it sees it was admitted.
      await provisionSessionDocs(req.params.sessionId, { extraUids: [uid] });
      await setLobbyStatus(req.params.sessionId, uid, 'admitted');
    } else if (action === 'remove' || entry.status === 'admitted') {
      // 'deny' on someone already admitted is a removal too: they must lose
      // the Firestore access and the call, not just change status.
      // Status first: from here on /api/livekit-token refuses this uid, so the
      // guest can't reconnect while being kicked.
      await setLobbyStatus(req.params.sessionId, uid, action === 'remove' ? 'removed' : 'denied');
      await revokeSessionUid(req.params.sessionId, uid);
      const kicked = await removeParticipantByUid(req.params.sessionId, uid, entry.name).catch((e) => {
        console.error('[lobby remove] LiveKit removal failed:', (e as Error).message);
        return 0;
      });
      return res.json({ ok: true, disconnected: kicked });
    } else {
      await setLobbyStatus(req.params.sessionId, uid, 'denied');
    }
    return res.json({ ok: true });
  } catch (error) {
    return send(res, errorResponse(error, '[lobby decide]'));
  }
}));

async function requireSessionTherapist(request: Request, sessionId: string) {
  const auth = await requireAuth(request);
  if (!auth.ok) return auth;
  // Cached in Redis when it passes: the lobby list is polled every few seconds.
  if ((await sessionTherapistStatus(auth.uid, sessionId)) !== 'ok') {
    return { ok: false as const, response: notYourProfile('this session') };
  }
  return auth;
}

// ---- /api/sessions/:sessionId/translation --------------------------------------

// POST /api/sessions/[sessionId]/translation — push the caption languages to
// everyone already in the LiveKit room, without a reconnect.
//
// The languages used to be signed into the access token only, so every toggle
// or language change minted a new token and remounted the whole call. Now the
// token carries them for the initial join, and changes mid-call are applied
// here as participant attributes via the server API. Still server-side, so a
// participant cannot redirect someone else's audio to a different model.
//
// Body: { enabled: boolean, therapist: string, client: string } — the
// language each side SPEAKS. Therapist-only, like the setting itself.
router.post('/sessions/:sessionId/translation', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'session-translation', limit: 60, windowMs: 10 * 60 * 1000 }, auth.uid)) return;

    const [session, therapistId] = await Promise.all([
      prisma.session.findUnique({ where: { id: req.params.sessionId } }),
      therapistIdForUser(auth.uid),
    ]);
    if (!session) {
      return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' });
    }
    if (session.therapistId !== therapistId) {
      return send(res, notYourProfile('this session'));
    }

    const body = req.body;
    const enabled = body.enabled === true;
    const therapist = isTranslationLanguage(body.therapist) ? body.therapist : null;
    const client = isTranslationLanguage(body.client) ? body.client : null;
    if (enabled && (!therapist || !client)) {
      return res.status(400).json({ error: 'Choose a language for both you and your client.' });
    }
    // Turning translation on streams both sides' audio to speech-to-text, so it
    // needs the same consent as captions: both participants agreed to AI
    // features for this session. Turning it off is always allowed. Same
    // dev-only bypass as /api/stt-token, never in production.
    const sttTestMode =
      process.env.NEXT_PUBLIC_STT_TEST_MODE === 'true' &&
      process.env.NODE_ENV !== 'production';
    if (enabled && !sttTestMode && !(await checkAIConsent(req.params.sessionId))) {
      return res.status(403).json({
        error: 'Both you and the client need to allow AI features before live translation can start.',
        code: 'AI_CONSENT_REQUIRED',
      });
    }

    const url = process.env.LIVEKIT_URL || process.env.NEXT_PUBLIC_LIVEKIT_URL;
    if (!url) {
      return res.status(500).json({ error: "Live translation isn't set up on the server yet. Ask an admin to configure video calls." });
    }
    const svc = new RoomServiceClient(
      url.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:'),
      process.env.LIVEKIT_API_KEY!,
      process.env.LIVEKIT_API_SECRET!,
    );

    let people;
    try {
      people = await svc.listParticipants(req.params.sessionId);
    } catch {
      // Room not created yet — nobody to update; the next token carries them.
      return res.json({ updated: 0 });
    }

    // You SPEAK your own language and READ the other side's. An empty value
    // deletes the attribute, which is the agent's off switch.
    let updated = 0;
    for (const p of people) {
      const role = p.attributes?.role;
      if (role !== 'therapist' && role !== 'client') continue;
      const source = role === 'therapist' ? therapist : client;
      const target = role === 'therapist' ? client : therapist;
      await svc.updateParticipant(req.params.sessionId, p.identity, {
        attributes: {
          source_lang: enabled ? source! : '',
          target_lang: enabled ? target! : '',
        },
      });
      updated++;
    }

    return res.json({ updated });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Translation update error'));
  }
}));
