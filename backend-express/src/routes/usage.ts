import { Router, type Request } from 'express';
import { appDb } from '@/lib/core/db';
import { requireAuth } from '@/lib/http/apiAuth';
import { errorResponse, notYourProfile } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';
import { optNumber, optStr } from '@/lib/http/validate';
import { adminOverride } from '@/lib/http/adminAccess';
import { rejectIfLimited } from '@/lib/http/rateLimit';

export const router = Router();

// ---- /api/usage ----------------------------------------------------------------

// The caller must own the therapist profile. Otherwise only an admin with
// people.write may log usage against a professional (audited).
async function mayAccessTherapist(req: Request, auth: { uid: string; email: string | null }, therapistId: string) {
  const therapist = await appDb.profileTherapist.findUnique({ where: { id: therapistId }, select: { userId: true } });
  if (therapist?.userId === auth.uid) return true;
  return adminOverride(req, auth, 'people.write', 'usage.log_for_therapist', { type: 'ProfileTherapist', id: therapistId });
}

const ALLOWED_TYPES = ['AI_ANALYSIS', 'TRANSCRIPTION', 'MODULE_LAUNCH'];

// POST /api/usage — log a resource-usage event for a therapist.
// Body: { therapistId (ProfileTherapist.id), type, label?, sessionId?, count? }
router.post('/usage', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'usage-log', limit: 600, windowMs: 60 * 60 * 1000 }, auth.uid)) return;

    const { therapistId, type, label, sessionId, count } = req.body;

    if (typeof therapistId !== 'string' || !therapistId || therapistId.length > 100 || !ALLOWED_TYPES.includes(type)) {
      return res.status(400).json({ error: "We couldn't record this usage. Refresh the page and try again." });
    }
    const cleanLabel = optStr(label, 'The label', 200);
    const cleanSessionId = optStr(sessionId, 'The session', 100);
    const n = optNumber(count, 'The count', 1, 100_000);
    if (!(await mayAccessTherapist(req, auth, therapistId))) {
      return send(res, notYourProfile('this therapist profile'));
    }

    // Ignore unknown therapists rather than erroring (logging must never break UX),
    // and store nothing for one an admin excluded from usage tracking.
    const therapist = await appDb.profileTherapist.findUnique({ where: { id: therapistId }, select: { trackUsage: true } });
    if (!therapist?.trackUsage) {
      return res.json({ ok: false });
    }

    await appDb.usageEvent.create({
      data: {
        therapistId,
        type,
        label: cleanLabel ?? null,
        sessionId: cleanSessionId ?? null,
        count: n ? Math.round(n) : 1,
      },
    });

    return res.json({ ok: true });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Usage log error'));
  }
}));
