import { Router, type Request } from 'express';
import { prisma } from '@/lib/core/db';
import { therapistIdForUser } from '@/lib/core/links';
import { requireAuth } from '@/lib/http/apiAuth';
import { requireTherapist } from '@/lib/http/progressAuth';
import { requireActivePlan } from '@/lib/billing/subscriptions';
import { errorResponse, notYourProfile } from '@/lib/http/apiError';
import { handle, queryParams, send } from '@/lib/http/reply';
import { reqStr } from '@/lib/http/validate';
import { adminOverride } from '@/lib/http/adminAccess';

export const router = Router();

// ---- /api/notes ----------------------------------------------------------------

// Session notes belong to the session's therapist. Admins whose role has
// phi.read may read them too; each such read is audited as phi.reveal.
async function mayAccessSession(req: Request, auth: { uid: string; email: string | null }, sessionId: string) {
  const [session, therapistId] = await Promise.all([
    prisma.session.findUnique({ where: { id: sessionId }, select: { therapistId: true } }),
    therapistIdForUser(auth.uid),
  ]);
  if (!session) return false;
  if (therapistId && session.therapistId === therapistId) return true;
  return adminOverride(req, auth, 'phi.read', 'phi.reveal', { type: 'Session', id: sessionId }, { scope: 'session.notes' });
}


router.get('/notes', handle(async (req, res) => {
  try {
    const searchParams = queryParams(req);
    const sessionId = searchParams.get('sessionId');
    const clientId = searchParams.get('clientId');
    if ((sessionId && sessionId.length > 100) || (clientId && clientId.length > 100)) {
      return res.status(400).json({ error: 'That session or client id is not valid.' });
    }

    // Every session note this therapist wrote for one client (client profile).
    if (clientId) {
      const auth = await requireTherapist(req);
      if (!auth.ok) return send(res, auth.response);
      const notes = await prisma.therapistNote.findMany({
        where: { therapistId: auth.therapist.id, session: { clientId } },
        include: { session: { select: { id: true, scheduledAt: true } } },
        orderBy: { createdAt: 'desc' },
      });
      return res.json({ notes });
    }

    if (!sessionId) {
      return res.status(400).json({ error: 'Choose a session or client to see its notes.' });
    }
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (!(await mayAccessSession(req, auth, sessionId))) {
      return send(res, notYourProfile("this session's notes"));
    }

    const notes = await prisma.therapistNote.findMany({
      where: { sessionId },
      orderBy: { createdAt: 'desc' },
    });

    return res.json({ notes });
  } catch (error: any) {
    return send(res, errorResponse(error, 'notes GET'));
  }
}));

router.post('/notes', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);

    const { content, isPrivate } = req.body;
    const sessionId = reqStr(req.body.sessionId, 'The session', 100);
    const therapistId = reqStr(req.body.therapistId, 'The therapist profile', 100);
    if (isPrivate !== undefined && typeof isPrivate !== 'boolean') {
      return res.status(400).json({ error: 'isPrivate must be true or false.' });
    }
    // Only the session's own therapist may write its notes.
    const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { therapistId: true } });
    if (!session || session.therapistId !== therapistId || session.therapistId !== (await therapistIdForUser(auth.uid))) {
      return send(res, notYourProfile('this session'));
    }
    const noPlan = await requireActivePlan({ therapistId }, 'save session notes');
    if (noPlan) return send(res, noPlan);

    const noteContent = reqStr(content, 'The note', 20_000);
    const note = await prisma.therapistNote.create({
      data: {
        sessionId,
        therapistId,
        content: noteContent,
        isPrivate: isPrivate === false ? false : true,
      },
    });

    return res.json({ note });
  } catch (error: any) {
    return send(res, errorResponse(error, 'notes POST'));
  }
}));
