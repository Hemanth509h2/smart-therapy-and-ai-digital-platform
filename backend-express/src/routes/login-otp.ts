import { Router, type Request, type Response } from 'express';
import { adminAuth } from '@/lib/core/firebaseAdmin';
import { appDb, prisma } from '@/lib/core/db';
import { mailConfigured } from '@/lib/core/mail';
import { identifyCaller } from '@/lib/http/apiAuth';
import { errorResponse } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';
import { clientIp, limitByIp, rejectIfLimited } from '@/lib/http/rateLimit';
import { isEmailAddress, sendServiceEmail } from '@/lib/email/notify';
import { loginOtpEmail } from '@/lib/email/templates';
import {
  OTP_LENGTH, OTP_MAX_ATTEMPTS, OTP_MAX_SENDS, OTP_RESEND_MS, OTP_TTL_MS,
  codesMatch, hashCode, isVerified, markVerified, maskEmail, needsOtp, newCode,
  rememberVerified, signInOf, type SignIn,
} from '@/lib/auth/loginOtp';
import { describeDevice } from './login-alert';

export const router = Router();

// ---- /api/auth/otp/* ----------------------------------------------------------
//
// The second step of an email-and-password sign-in (see lib/auth/loginOtp.ts).
// The website calls these with the ID token Firebase just issued; every other
// API answers that token with 401 OTP_REQUIRED until /verify succeeds.
//
//   POST /api/auth/otp/send            emails a 6-digit code (or says none is needed)
//   POST /api/auth/otp/verify { code } confirms the sign-in
//   POST /api/auth/otp/carry { previousToken }
//        a confirmed session re-entered its password (step-up for admin
//        actions, account deletion); Firebase gives the new token a new
//        auth_time, so carry the confirmation over instead of asking again.

const ipLimit = limitByIp(
  { name: 'login-otp-ip', limit: 60, windowMs: 60 * 60 * 1000 },
  'Too many sign-in attempts from this network. Wait a while and try again.'
);
const SEND_LIMIT = { name: 'login-otp-send', limit: 10, windowMs: 60 * 60 * 1000 };
const VERIFY_LIMIT = { name: 'login-otp-verify', limit: 20, windowMs: 15 * 60 * 1000 };
const CARRY_LIMIT = { name: 'login-otp-carry', limit: 20, windowMs: 60 * 60 * 1000 };

const MINUTES = Math.round(OTP_TTL_MS / 60_000);

/** The caller's sign-in, or a response already sent. */
async function callerSignIn(req: Request, res: Response): Promise<{ signIn: SignIn; email: string | null } | null> {
  const auth = await identifyCaller(req);
  if (!auth.ok) {
    send(res, auth.response);
    return null;
  }
  const signIn = signInOf(auth.uid, auth.decoded);
  if (!needsOtp(signIn)) {
    // Google, invite guests, the dev bypass, or OTP switched off.
    res.json({ required: false });
    return null;
  }
  return { signIn, email: auth.email };
}

const rowWhere = (s: SignIn) => ({ userId_authTime: { userId: s.uid, authTime: s.authTime } });

router.post('/auth/otp/send', ipLimit, handle(async (req, res) => {
  try {
    const caller = await callerSignIn(req, res);
    if (!caller) return;
    const { signIn, email } = caller;
    if (await isVerified(signIn)) return res.json({ required: false });

    if (!email || !isEmailAddress(email)) {
      return res.status(400).json({ error: "Your account has no email address we can send a code to. Contact support." });
    }
    const devLog = !mailConfigured() && process.env.NODE_ENV !== 'production' && !process.env.VERCEL;
    if (!mailConfigured() && !devLog) {
      console.error('[login-otp] SMTP is not configured; email-and-password sign-in cannot finish (set LOGIN_OTP=off to disable codes)');
      return res.status(503).json({ error: "We can't email sign-in codes right now. Sign in with Google, or contact support." });
    }
    if (await rejectIfLimited(res, SEND_LIMIT, signIn.uid, 'Too many codes requested. Wait a while, then sign in again.')) return;

    const now = new Date();
    const row = await appDb.loginOtp.findUnique({ where: rowWhere(signIn) });
    if (row?.lastSentAt && now.getTime() - row.lastSentAt.getTime() < OTP_RESEND_MS) {
      const wait = Math.ceil((row.lastSentAt.getTime() + OTP_RESEND_MS - now.getTime()) / 1000);
      // A code is already on its way (e.g. the page reloaded): don't send another.
      return res.json({ required: true, sentTo: maskEmail(email), resendIn: wait, expiresIn: Math.round(OTP_TTL_MS / 1000), length: OTP_LENGTH });
    }
    if ((row?.sends ?? 0) >= OTP_MAX_SENDS) {
      return res.status(429).json({ error: 'Too many codes for this sign-in. Sign out and sign in again to get a new one.', code: 'OTP_SIGN_IN_AGAIN' });
    }

    const code = newCode();
    const data = { codeHash: hashCode(signIn, code), expiresAt: new Date(now.getTime() + OTP_TTL_MS), attempts: 0, lastSentAt: now };
    await appDb.loginOtp.upsert({
      where: rowWhere(signIn),
      create: { userId: signIn.uid, authTime: signIn.authTime, ...data, sends: 1 },
      update: { ...data, sends: { increment: 1 } },
    });

    if (devLog) {
      console.warn(`[login-otp] SMTP not configured (development): sign-in code for ${signIn.uid} is ${code}`);
    } else {
      const firstName = await prisma.user
        .findUnique({ where: { id: signIn.uid }, select: { role: true } })
        .then((u) =>
          u?.role === 'ADMIN'
            ? appDb.profileAdmin.findUnique({ where: { userId: signIn.uid }, select: { firstName: true } })
            : appDb.profileTherapist.findUnique({ where: { userId: signIn.uid }, select: { firstName: true } })
        )
        .then((p) => p?.firstName ?? null)
        .catch(() => null);
      try {
        await sendServiceEmail('account', email, loginOtpEmail({ firstName, code, minutes: MINUTES, device: describeDevice(req.get('user-agent')) }));
      } catch (e) {
        // Let them ask again straight away instead of waiting out the resend timer.
        await appDb.loginOtp.update({ where: rowWhere(signIn), data: { lastSentAt: null, sends: { decrement: 1 } } }).catch(() => {});
        throw e;
      }
    }

    return res.json({ required: true, sentTo: maskEmail(email), resendIn: Math.round(OTP_RESEND_MS / 1000), expiresIn: Math.round(OTP_TTL_MS / 1000), length: OTP_LENGTH });
  } catch (error) {
    return send(res, errorResponse(error, 'Sign-in code send error', "We couldn't email your sign-in code. Please try again."));
  }
}));

router.post('/auth/otp/verify', ipLimit, handle(async (req, res) => {
  try {
    const caller = await callerSignIn(req, res);
    if (!caller) return;
    const { signIn } = caller;
    if (await rejectIfLimited(res, VERIFY_LIMIT, signIn.uid, 'Too many attempts. Wait a few minutes and try again.')) return;

    const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\s+/g, '') : '';
    if (!new RegExp(`^\\d{${OTP_LENGTH}}$`).test(code)) {
      return res.status(400).json({ error: `Enter the ${OTP_LENGTH}-digit code from the email.`, code: 'OTP_INVALID' });
    }

    const row = await appDb.loginOtp.findUnique({ where: rowWhere(signIn) });
    if (row?.verifiedAt) {
      rememberVerified(signIn, row.verifiedAt);
      return res.json({ ok: true });
    }
    if (!row?.codeHash || row.expiresAt.getTime() < Date.now()) {
      return res.status(400).json({ error: 'This code has expired. Send a new code and try again.', code: 'OTP_EXPIRED' });
    }
    if (row.attempts >= OTP_MAX_ATTEMPTS) {
      return res.status(429).json({ error: 'Too many wrong codes. Send a new code and try again.', code: 'OTP_EXPIRED' });
    }

    if (!codesMatch(row.codeHash, signIn, code)) {
      const updated = await appDb.loginOtp.update({ where: rowWhere(signIn), data: { attempts: { increment: 1 } } });
      const left = OTP_MAX_ATTEMPTS - updated.attempts;
      if (left <= 0) {
        await appDb.loginOtp.update({ where: rowWhere(signIn), data: { codeHash: null } });
        return res.status(429).json({ error: 'Too many wrong codes. Send a new code and try again.', code: 'OTP_EXPIRED' });
      }
      return res.status(400).json({
        error: `That code isn't right. ${left} ${left === 1 ? 'try' : 'tries'} left.`,
        code: 'OTP_INVALID',
      });
    }

    await markVerified(signIn);
    console.log(`[login-otp] sign-in confirmed uid=${signIn.uid} ip=${clientIp(req)}`);
    return res.json({ ok: true });
  } catch (error) {
    return send(res, errorResponse(error, 'Sign-in code verify error', "We couldn't check your code. Please try again."));
  }
}));

router.post('/auth/otp/carry', ipLimit, handle(async (req, res) => {
  try {
    const caller = await callerSignIn(req, res);
    if (!caller) return;
    const { signIn } = caller;
    if (await rejectIfLimited(res, CARRY_LIMIT, signIn.uid)) return;
    if (await isVerified(signIn)) return res.json({ required: false });

    const previous = typeof req.body?.previousToken === 'string' ? req.body.previousToken : '';
    const decoded = previous ? await adminAuth().verifyIdToken(previous).catch(() => null) : null;
    const before = decoded ? signInOf(decoded.uid, decoded) : null;
    // Only from a session of the same account that could already use the API:
    // a Google sign-in, or an email-and-password one that entered its code.
    const trusted = before && before.uid === signIn.uid && (!needsOtp(before) || (await isVerified(before)));
    if (!trusted) {
      return res.status(401).json({ error: 'Enter the sign-in code we emailed you to continue.', code: 'OTP_REQUIRED' });
    }
    await markVerified(signIn);
    return res.json({ required: false });
  } catch (error) {
    return send(res, errorResponse(error, 'Sign-in code carry error', "We couldn't confirm your sign-in. Please try again."));
  }
}));
