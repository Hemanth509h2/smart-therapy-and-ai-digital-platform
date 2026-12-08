import { randomUUID } from 'crypto';
import type { Invite, Session } from '@prisma/client';
import { prisma } from '@/lib/core/db';

/** Get (or create) the patient join invite for a session. The invite is
 *  CLAIMED with claimedClientId = session.clientId and sessionId = session.id,
 *  so opening the link lands the patient in this session's room and no other:
 *  a link emailed for next week's session can't open today's, and ending one
 *  session doesn't kill the link of another. */
export async function getOrCreateGuestInvite(session: Session) {
  const existing = await prisma.invite.findFirst({
    where: {
      sessionId: session.id,
      status: 'CLAIMED',
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    orderBy: { createdAt: 'desc' },
  });
  if (existing) return existing;

  const client = await prisma.profileClient.findUniqueOrThrow({ where: { id: session.clientId } });
  return prisma.invite.create({
    data: {
      token: randomUUID(),
      therapistId: session.therapistId,
      firstName: client.firstName,
      lastName: client.lastName,
      diagnosis: client.diagnosis,
      phoneNumber: client.phoneNumber,
      scheduledAt: session.scheduledAt,
      status: 'CLAIMED',
      claimedClientId: client.id,
      sessionId: session.id,
    },
  });
}

/** The session a CLAIMED invite opens. Links made before Invite.sessionId
 *  existed (sessionId null) open the newest session of therapist + client,
 *  as they always did. */
export async function sessionForInvite(invite: Pick<Invite, 'sessionId' | 'claimedClientId' | 'therapistId'>) {
  const select = { id: true, status: true } as const;
  if (invite.sessionId) return prisma.session.findUnique({ where: { id: invite.sessionId }, select });
  if (!invite.claimedClientId) return null;
  return prisma.session.findFirst({
    where: { clientId: invite.claimedClientId, therapistId: invite.therapistId },
    orderBy: { createdAt: 'desc' },
    select,
  });
}
