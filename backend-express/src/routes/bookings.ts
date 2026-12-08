import { Router, type Request } from 'express';
import { prisma, appDb } from '@/lib/core/db';
import { withTherapists } from '@/lib/core/links';
import { requireActivePlan } from '@/lib/billing/subscriptions';
import { requireAuth } from '@/lib/http/apiAuth';
import { errorResponse, notYourProfile } from '@/lib/http/apiError';
import { handle, queryParams, send } from '@/lib/http/reply';
import { clientOfTherapist } from '@/lib/core/ownership';
import { optNumber, optStr, reqDate, reqStr } from '@/lib/http/validate';
import { adminOverride } from '@/lib/http/adminAccess';
import { rejectIfLimited } from '@/lib/http/rateLimit';

export const router = Router();

// ---- /api/bookings -------------------------------------------------------------

// The caller must own the referenced therapist/client profile. Otherwise an
// admin may read them with phi.read (bookings carry client records; audited as
// phi.reveal) or book on a professional's behalf with people.write (audited).
async function mayAccess(
  req: Request,
  auth: { uid: string; email: string | null },
  ref: { therapistId?: string | null; clientId?: string | null },
  mode: 'read' | 'write'
) {
  const [therapist, client] = await Promise.all([
    ref.therapistId
      ? appDb.profileTherapist.findUnique({ where: { id: ref.therapistId }, select: { userId: true } })
      : null,
    ref.clientId
      ? prisma.profileClient.findUnique({ where: { id: ref.clientId }, select: { userId: true } })
      : null,
  ]);
  const owns = ref.therapistId ? therapist?.userId === auth.uid : client?.userId === auth.uid;
  if (owns) return true;
  const target = ref.therapistId
    ? { type: 'ProfileTherapist', id: ref.therapistId }
    : { type: 'ProfileClient', id: ref.clientId ?? null };
  return mode === 'read'
    ? adminOverride(req, auth, 'phi.read', 'phi.reveal', target, { scope: 'bookings' })
    : adminOverride(req, auth, 'people.write', 'booking.create_for_therapist', target);
}


router.get('/bookings', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);

    const searchParams = queryParams(req);
    const therapistId = optStr(searchParams.get('therapistId'), 'The therapist profile', 100);
    const clientId = optStr(searchParams.get('clientId'), 'The client', 100);
    if ((therapistId || clientId) && !(await mayAccess(req, auth, { therapistId, clientId }, 'read'))) {
      return send(res, notYourProfile('these bookings'));
    }

    if (therapistId) {
      const bookings = await prisma.booking.findMany({
        where: { therapistId },
        include: {
          client: true,
        },
        orderBy: { dateTime: 'asc' },
      });
      return res.json({ bookings });
    }

    if (clientId) {
      const bookings = await prisma.booking.findMany({
        where: { clientId },
        orderBy: { dateTime: 'asc' },
      });
      // Clients see this list: names only, not the whole therapist profile.
      return res.json({ bookings: await withTherapists(bookings, { firstName: true, lastName: true }) });
    }

    return res.status(400).json({ error: 'Choose whose bookings to show.' });
  } catch (error: any) {
    return send(res, errorResponse(error, 'bookings GET'));
  }
}));

router.post('/bookings', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'booking-create', limit: 60, windowMs: 60 * 60 * 1000 }, auth.uid)) return;

    const { dateTime, duration } = req.body;
    const therapistId = reqStr(req.body.therapistId, 'The therapist profile', 100);
    const clientId = reqStr(req.body.clientId, 'The client', 100);
    if (!(await mayAccess(req, auth, { therapistId }, 'write'))) {
      return send(res, notYourProfile('this therapist profile'));
    }
    const when = reqDate(dateTime, 'The booking date');
    const minutes = optNumber(duration, 'The duration (minutes)', 5, 600);
    // Only this therapist's own clients.
    if (!(await clientOfTherapist(therapistId, clientId))) {
      return res.status(404).json({ error: "We couldn't find that client. They may have been removed." });
    }
    const noPlan = await requireActivePlan({ therapistId }, 'book a session');
    if (noPlan) return send(res, noPlan);

    const booking = await prisma.booking.create({
      data: {
        therapistId,
        clientId,
        dateTime: when,
        duration: minutes ? Math.round(minutes) : 50,
      },
    });

    return res.json({ booking });
  } catch (error: any) {
    return send(res, errorResponse(error, 'bookings POST'));
  }
}));
