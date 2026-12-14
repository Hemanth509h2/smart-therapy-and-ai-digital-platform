import { Router } from 'express';
import { adminAuth } from '@/lib/core/firebaseAdmin';
import { prisma } from '@/lib/core/db';
import { mailConfigured } from '@/lib/core/mail';
import { requireAuth } from '@/lib/http/apiAuth';
import { isWorkers } from '@/lib/core/runtime';
import { errorResponse } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';
import { clientIp, limitByIp, rejectIfLimited } from '@/lib/http/rateLimit';
import { isEmailAddress, sendServiceEmail } from '@/lib/email/notify';
import { signupCodeEmail } from '@/lib/email/templates';
import {
  CODE_LENGTH, CODE_TTL_MS, RESEND_MS,
  checkChallenge, issueChallenge, maskEmail, needsEmailCode, newCode, signupCodeConfigured,
} from '@/lib/auth/signupCode';

export const router = Router();

// ---- /api/auth/signup-code/* ----------------------------------------------------
//
// Email confirmation for new email-and-password accounts (lib/auth/signupCode.ts).
//
//   POST /api/auth/signup-code/send
//        emails a 6-digit code, or answers { required: false } when this
//        account doesn't need one (already verified, Google, or an existing
//        STAAD account)
//   POST /api/auth/signup-code/verify { code, challenge }
//        checks the code and marks the Firebase user's email verified; the
//        browser then refreshes its ID token

const ipLimit = limitByIp(
  { name: 'signup-code-ip', limit: 60, windowMs: 60 * 60 * 1000 },
  'Too many attempts from this network. Wait a while and try again.'
);
const RESEND_LIMIT = { name: 'signup-code-resend', limit: 1, windowMs: RESEND_MS };
const SEND_LIMIT = { name: 'signup-code-send', limit: 6, windowMs: 60 * 60 * 1000 };
// Per address too: deleting and recreating a Firebase account gives a new uid
// (fresh per-uid limits) but the same victim inbox.
const SEND_EMAIL_LIMIT = { name: 'signup-code-email', limit: 6, windowMs: 60 * 60 * 1000 };
const VERIFY_LIMIT = { name: 'signup-code-verify', limit: 10, windowMs: 15 * 60 * 1000 };

const MINUTES = Math.round(CODE_TTL_MS / 60_000);

/** Only accounts without a STAAD profile yet are asked: existing ones never are. */
async function hasAccount(uid: string) {
  return !!(await prisma.user.findUnique({ where: { id: uid }, select: { id: true } }));
}

router.post('/auth/signup-code/send', ipLimit, handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    const { uid, email } = auth;
    if (!needsEmailCode(auth.decoded) || (await hasAccount(uid))) return res.json({ required: false });

    if (!email || !isEmailAddress(email)) {
      return res.status(400).json({ error: 'Your account has no email address we can send a code to. Contact support.' });
    }
    const devLog = !mailConfigured() && process.env.NODE_ENV !== 'production' && !process.env.VERCEL && !isWorkers();
    if ((!mailConfigured() && !devLog) || !signupCodeConfigured()) {
      console.error('[signup-code] SMTP or SIGNUP_CODE_SECRET/UNSUBSCRIBE_SECRET missing; password sign-ups cannot confirm their email (set SIGNUP_EMAIL_CODE=off to skip the check)');
      return res.status(503).json({ error: "We can't email confirmation codes right now. Sign up with Google, or contact support." });
    }
    if (await rejectIfLimited(res, RESEND_LIMIT, uid, 'Wait a few seconds before asking for another code.')) return;
    if (await rejectIfLimited(res, SEND_LIMIT, uid, 'Too many codes requested. Wait a while and try again.')) return;
    if (await rejectIfLimited(res, SEND_EMAIL_LIMIT, email.toLowerCase(), 'Too many codes requested. Wait a while and try again.')) return;

    const code = newCode();
    const { challenge } = issueChallenge(uid, email, code);
    if (devLog) {
      console.warn(`[signup-code] SMTP not configured (development): email code for ${uid} is ${code}`);
    } else {
      await sendServiceEmail('account', email, signupCodeEmail({ code, minutes: MINUTES }));
    }
    return res.json({
      required: true,
      challenge,
      sentTo: maskEmail(email),
      resendIn: Math.round(RESEND_MS / 1000),
      expiresIn: Math.round(CODE_TTL_MS / 1000),
      length: CODE_LENGTH,
    });
  } catch (error) {
    return send(res, errorResponse(error, 'Signup code send error', "We couldn't email your code. Please try again."));
  }
}));

router.post('/auth/signup-code/verify', ipLimit, handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    const { uid, email } = auth;
    if (!needsEmailCode(auth.decoded) || (await hasAccount(uid))) return res.json({ ok: true });
    if (await rejectIfLimited(res, VERIFY_LIMIT, uid, 'Too many attempts. Wait a few minutes and try again.')) return;

    const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\s+/g, '') : '';
    const challenge = typeof req.body?.challenge === 'string' ? req.body.challenge : '';
    if (!new RegExp(`^\\d{${CODE_LENGTH}}$`).test(code)) {
      return res.status(400).json({ error: `Enter the ${CODE_LENGTH}-digit code from the email.`, code: 'CODE_INVALID' });
    }
    const result = email && challenge ? checkChallenge(challenge, uid, email, code) : 'expired';
    if (result === 'expired') {
      return res.status(400).json({ error: 'This code has expired. Send a new code and try again.', code: 'CODE_EXPIRED' });
    }
    if (result === 'wrong') {
      return res.status(400).json({ error: "That code isn't right. Check the email and try again.", code: 'CODE_INVALID' });
    }

    await adminAuth().updateUser(uid, { emailVerified: true });
    console.log(`[signup-code] email confirmed uid=${uid} ip=${clientIp(req)}`);
    return res.json({ ok: true });
  } catch (error) {
    return send(res, errorResponse(error, 'Signup code verify error', "We couldn't check your code. Please try again."));
  }
}));
