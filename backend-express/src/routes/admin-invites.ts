import { Router } from 'express';
import { prisma, appDb } from '@/lib/core/db';
import { requireAuth } from '@/lib/http/apiAuth';
import { audit } from '@/lib/admin/audit';
import { adminAuth } from '@/lib/core/firebaseAdmin';
import { therapistForUser } from '@/lib/core/links';
import { errorResponse } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';
import { limitByIp } from '@/lib/http/rateLimit';

export const router = Router();

// Per IP, against guessing admin invite tokens.
const adminInviteLimit = limitByIp({ name: 'admin-invite-token', limit: 20, windowMs: 10 * 60 * 1000 });

// ---- /api/admin-invites/:token -------------------------------------------------

// Admin invite acceptance. Deliberately NOT under /api/admin: the person
// accepting isn't an admin yet. The 32-byte token is the secret; accepting
// additionally requires being signed in with the invited email.

function inviteState(invite: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date }) {
  if (invite.acceptedAt) return 'accepted';
  if (invite.revokedAt) return 'revoked';
  if (invite.expiresAt.getTime() < Date.now()) return 'expired';
  return 'valid';
}

// GET /api/admin-invites/[token] — what the invite page shows. No sign-in needed.
router.get('/admin-invites/:token', adminInviteLimit, handle(async (req, res) => {
  try {
    const invite = await appDb.adminInvite.findUnique({ where: { token: req.params.token } });
    if (!invite) return res.status(404).json({ error: 'That invite link is not valid. Ask the admin who invited you for a new invite.' });
    const state = inviteState(invite);
    return res.json({
      email: invite.email,
      adminRole: invite.adminRole,
      expiresAt: invite.expiresAt,
      state,
      valid: state === 'valid',
    });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin invite GET error', "We couldn't load this invite. Please try again."));
  }
}));

// POST /api/admin-invites/[token] — accept. Body: { firstName?, lastName? }
// The signed-in account's email must match the invite. An unverified email
// is accepted: holding a link that was sent to that address is the proof of
// ownership (password sign-ups confirm their email with a code only before
// creating a therapist profile; see routes/signup-code.ts).
router.post('/admin-invites/:token', adminInviteLimit, handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    const uid = auth.uid;
    if (uid.startsWith('guest:') || uid.startsWith('client:')) {
      return res.status(403).json({ error: 'Sign in with your own account (not a client or guest link) to accept this invite.' });
    }

    const invite = await appDb.adminInvite.findUnique({ where: { token: req.params.token } });
    if (!invite) return res.status(404).json({ error: 'That invite link is not valid. Ask the admin who invited you for a new invite.' });
    const state = inviteState(invite);
    if (state !== 'valid') {
      const why = { accepted: 'has already been used', revoked: 'was revoked', expired: 'has expired' }[state];
      return res.status(410).json({ error: `This invite ${why}.`, code: state });
    }

    const email = (auth.email || (await emailOf(uid)) || '').trim().toLowerCase();
    if (!email || email !== invite.email.toLowerCase()) {
      return res.status(403).json({ error: `This invite is for ${invite.email}. Sign in with that email to accept it.`, code: 'EMAIL_MISMATCH' });
    }

    const [existing, therapist] = await Promise.all([
      prisma.user.findUnique({ where: { id: uid }, include: { client: true } }),
      therapistForUser(uid),
    ]);
    if (existing?.role === 'ADMIN') {
      return res.status(409).json({ error: 'You are already an admin.', code: 'ALREADY_ADMIN' });
    }

    const body = req.body;
    const named = (existing && therapist) ?? existing?.client;
    const firstName = String(body.firstName || named?.firstName || 'Admin').trim().slice(0, 80);
    const lastName = String(body.lastName ?? named?.lastName ?? '').trim().slice(0, 80);

    const accepted = await appDb.$transaction(async (tx) => {
      // Claim the invite first so two concurrent accepts can't both succeed.
      const claimed = await tx.adminInvite.updateMany({
        where: { id: invite.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
        data: { acceptedAt: new Date() },
      });
      if (claimed.count !== 1) return false;
      await tx.profileAdmin.upsert({
        where: { userId: uid },
        update: { adminRole: invite.adminRole },
        create: { userId: uid, firstName, lastName, adminRole: invite.adminRole },
      });
      return true;
    });
    if (!accepted) {
      return res.status(410).json({ error: 'This invite is no longer valid.' });
    }
    // Not atomic with the profile above; the ADMIN role, which grants access, goes last.
    await prisma.user.upsert({
      where: { id: uid },
      update: { role: 'ADMIN' },
      create: { id: uid, email, role: 'ADMIN' },
    });

    // Mirror the role onto the Firebase custom claim, as the other role
    // writes do. Non-fatal (scripts/backfill-role-claims.mjs repairs it).
    try {
      const record = await adminAuth().getUser(uid);
      await adminAuth().setCustomUserClaims(uid, { ...(record.customClaims ?? {}), role: 'ADMIN' });
    } catch (e: any) {
      console.error('Failed to set role claim for', uid, e?.message);
    }

    await audit(req, { uid, email }, 'admin_invite.accept', { type: 'AdminInvite', id: invite.id }, {
      before: existing ? { role: existing.role } : null,
      after: { role: 'ADMIN', adminRole: invite.adminRole, invitedBy: invite.invitedBy },
    });

    return res.json({ success: true, adminRole: invite.adminRole });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin invite accept error', "We couldn't accept this invite. Please try again."));
  }
}));

// Fallback when the token carries no email (AUTH_DISABLED dev mode without
// x-dev-email): the account's Firebase record, then its DB row.
async function emailOf(uid: string) {
  try {
    return (await adminAuth().getUser(uid)).email ?? null;
  } catch {
    const user = await prisma.user.findUnique({ where: { id: uid }, select: { email: true } });
    return user?.email ?? null;
  }
}
