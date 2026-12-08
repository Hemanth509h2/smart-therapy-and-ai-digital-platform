import { Router } from 'express';
import { randomBytes } from 'crypto';
import { mailConfigured, sendMail } from '@/lib/core/mail';
import type { AdminRole } from '.prisma/app-client';
import { prisma, appDb } from '@/lib/core/db';
import { requireAdmin, requireRecentLogin } from '@/lib/http/apiAuth';
import { audit } from '@/lib/admin/audit';
import { appUrl } from '@/lib/core/app-url';
import { errorResponse } from '@/lib/http/apiError';
import { handle, queryParams, send } from '@/lib/http/reply';
import { rejectIfLimited } from '@/lib/http/rateLimit';
import { adminInviteEmail } from '@/lib/email/templates';

export const router = Router();

// ---- /api/admin/invites --------------------------------------------------------

const ADMIN_ROLES: AdminRole[] = ['SUPER_ADMIN', 'BILLING', 'SUPPORT', 'CONTENT'];
const ROLE_LABELS: Record<AdminRole, string> = {
  SUPER_ADMIN: 'Super admin',
  BILLING: 'Billing',
  SUPPORT: 'Support',
  CONTENT: 'Content',
};
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// POST /api/admin/invites — invite someone to become an admin. Body: { email, adminRole }
// The link is emailed when SMTP is configured, and always returned so it can
// be copied and sent another way. Accepting requires signing in with the
// invited email (see /api/admin-invites/[token]). Any earlier open invite for
// the same email is revoked, so only the newest link works.
router.post('/admin/invites', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'admins.manage');
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'admin-invite-send', limit: 30, windowMs: 60 * 60 * 1000 }, auth.uid)) return;
    const stepUp = requireRecentLogin(auth);
    if (stepUp) return send(res, stepUp);

    const body = req.body;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const adminRole: AdminRole = body.adminRole ?? 'SUPPORT';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address, like name@example.com.' });
    }
    if (!ADMIN_ROLES.includes(adminRole)) {
      return res.status(400).json({ error: 'Choose a valid admin role.' });
    }

    const existingAdmin = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, role: 'ADMIN' },
      select: { id: true },
    });
    if (existingAdmin) {
      return res.status(409).json({ error: 'That email already belongs to an admin.' });
    }

    const token = randomBytes(32).toString('hex');
    const invite = await appDb.$transaction(async (tx) => {
      await tx.adminInvite.updateMany({
        where: { email, acceptedAt: null, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return tx.adminInvite.create({
        data: {
          email,
          adminRole,
          token,
          invitedBy: auth.uid,
          expiresAt: new Date(Date.now() + INVITE_TTL_MS),
        },
      });
    });

    const link = `${appUrl(req)}/admin/invite/${token}`;
    const emailed = await sendInviteEmail(email, adminRole, link, auth.email);

    await audit(req, auth, 'admin_invite.create', { type: 'AdminInvite', id: invite.id }, {
      after: { email, adminRole, expiresAt: invite.expiresAt, emailed },
    });

    return res.json({
      success: true,
      invite: {
        id: invite.id,
        email,
        adminRole,
        expiresAt: invite.expiresAt,
        createdAt: invite.createdAt,
      },
      link,
      emailed,
    });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin invite POST error', "We couldn't create the admin invite. Please try again."));
  }
}));

// DELETE /api/admin/invites?id= — revoke an open invite.
router.delete('/admin/invites', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'admins.manage');
    if (!auth.ok) return send(res, auth.response);

    const id = queryParams(req).get('id');
    if (!id) return res.status(400).json({ error: "We couldn't tell which invite to revoke. Refresh the page and try again." });

    const invite = await appDb.adminInvite.findUnique({ where: { id } });
    if (!invite) return res.status(404).json({ error: "We couldn't find this invite. It may already have been revoked." });
    if (invite.acceptedAt) {
      return res.status(409).json({ error: "This invite has already been accepted, so it can't be revoked. Remove the admin instead." });
    }
    if (!invite.revokedAt) {
      await appDb.adminInvite.update({ where: { id }, data: { revokedAt: new Date() } });
      await audit(req, auth, 'admin_invite.revoke', { type: 'AdminInvite', id }, {
        before: { email: invite.email, adminRole: invite.adminRole },
      });
    }
    return res.json({ success: true });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin invite DELETE error', "We couldn't revoke the admin invite. Please try again."));
  }
}));

// Sends the invite via SMTP (same setup as /api/support). Returns false
// instead of throwing when SMTP isn't configured or sending fails — the
// caller still gets the link to share by hand.
async function sendInviteEmail(to: string, adminRole: AdminRole, link: string, invitedBy: string | null) {
  if (!mailConfigured()) {
    console.warn('Admin invite email not sent: SMTP_USER / SMTP_PASS missing');
    return false;
  }
  try {
    const email = adminInviteEmail({ to, roleLabel: ROLE_LABELS[adminRole], link, invitedBy });
    await sendMail('account', { to, ...email });
    return true;
  } catch (e: any) {
    console.error('Admin invite email failed:', e?.message);
    return false;
  }
}
