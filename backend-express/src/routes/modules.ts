import { Router } from 'express';
import { logError } from '@/lib/http/apiError'
import { appDb, prisma } from '@/lib/core/db';
import { firestore } from '@/lib/core/firestore';
import { requireAuth } from '@/lib/http/apiAuth';
import { requireTherapist } from '@/lib/http/progressAuth';
import { errorResponse } from '@/lib/http/apiError';
import { provisionPreviewRoom } from '@/lib/sessions/session-provisioning';
import { requireActivePlan } from '@/lib/billing/subscriptions';
import { handle, send } from '@/lib/http/reply';
import { rejectIfLimited } from '@/lib/http/rateLimit';
import { ALL_MODULE_IDS } from '@/lib/modules/modules';

export const router = Router();

// Therapist-only module switch. The database permission check stays server
// side; browser clients cannot write activeModuleId directly (firestore.rules).
router.post('/sessions/:sessionId/module', handle(async (req, res) => {
  try {
    const auth = await requireTherapist(req);
    if (!auth.ok) return send(res, auth.response);
    const { moduleId } = req.body as { moduleId?: unknown };
    if (moduleId !== null && (typeof moduleId !== 'string' || !ALL_MODULE_IDS.includes(moduleId))) {
      return res.status(400).json({ error: 'This module is not available.' });
    }
    const session = await prisma.session.findFirst({
      where: { id: req.params.sessionId, therapistId: auth.therapist.id },
      select: { id: true },
    });
    if (!session) return res.status(404).json({ error: 'This session is unavailable.' });
    if (typeof moduleId === 'string') {
      const noPlan = await requireActivePlan({ therapistId: auth.therapist.id }, 'open modules');
      if (noPlan) return send(res, noPlan);
      const permitted = auth.therapist.allModulesAllowed || auth.therapist.moduleAccess.includes(moduleId);
      if (!permitted) return res.status(403).json({ error: 'This module is not included in your plan.' });
      const setting = await appDb.moduleSetting.findUnique({ where: { moduleId }, select: { enabled: true } });
      if (setting?.enabled === false) return res.status(403).json({ error: 'This module is currently unavailable.' });
    }

    await firestore().collection('liveSessions').doc(session.id).update({
      activeModuleId: moduleId,
      ...(typeof moduleId === 'string' ? { 'whiteboard.active': false } : {}),
      'timestamps.updatedAt': new Date().toISOString(),
    });
    return res.json({ ok: true });
  } catch (error: any) {
    return send(res, errorResponse(error, 'sessions/module POST', 'Could not change the active module.'));
  }
}));

// ---- /api/modules/settings -----------------------------------------------------

// GET /api/modules/settings — admin module overrides for the therapist app:
// which modules are switched off globally and which are featured.
router.get('/modules/settings', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);

    const rows = await appDb.moduleSetting.findMany({
      where: { OR: [{ enabled: false }, { featured: true }] },
      select: { moduleId: true, enabled: true, featured: true },
    });
    return res.json({
      disabled: rows.filter((r) => !r.enabled).map((r) => r.moduleId),
      featured: rows.filter((r) => r.enabled && r.featured).map((r) => r.moduleId),
    });
  } catch (error: any) {
    logError('Module settings GET error', error);
    return res.status(500).json({ error: "We couldn't load your tool settings. Refresh the page to try again." });
  }
}));

// ---- /api/modules/preview ------------------------------------------------------

// POST /api/modules/preview — open the therapist's private module room, so a
// module can be used without starting a session: to preview it, or to run it
// with a client sitting in the same room. Modules keep their state in
// Firestore liveSessions/{id}, which only the uids in its allowedUids may use,
// so the room is provisioned server-side like a real session (see
// provisionPreviewRoom). No session, client or video call is involved.
// Needs an active plan, like running a module in a session.
router.post('/modules/preview', handle(async (req, res) => {
  try {
    const auth = await requireTherapist(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'module-preview', limit: 30, windowMs: 60 * 60 * 1000 }, auth.uid)) return;
    const noPlan = await requireActivePlan({ therapistId: auth.therapist.id }, 'open modules');
    if (noPlan) return send(res, noPlan);

    const sessionId = await provisionPreviewRoom(auth.uid, 'therapist');
    return res.json({ sessionId });
  } catch (error: any) {
    return send(res, errorResponse(error, 'modules/preview POST', "We couldn't open the module. Please try again."));
  }
}));
