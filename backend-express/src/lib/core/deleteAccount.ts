// Permanently removes a user and everything that belongs to them, in both
// databases and Firestore, so no orphan rows are left behind.
//
// For a therapist that includes their clients: the placeholder accounts they
// added (`client:` ids) and the invite guests (`guest:` ids) who only ever
// saw this therapist. Clients with their own sign-in are unlinked, not removed.
//
// Kept on purpose: payments (financial records) and the audit log.
//
// The Firebase sign-in account is not touched; callers delete it themselves.
import { prisma, appDb } from '@/lib/core/db';
import { therapistForUser } from '@/lib/core/links';
import { adminDb } from '@/lib/core/firebaseAdmin';
import { eachLimit } from '@/lib/core/firestore';

// Per-module shared state documents, moduleStates/{sessionId}_{moduleId}
// (frontend/src/services/sessionSync.ts). Keep in step with the modules that call it.
const MODULE_STATE_IDS = ['memory_match', 'talking_calculator'];

// Leftover Firestore data is recorded in the (append-only) audit log and
// retried by the daily cleanup job (retryFirestoreCleanup below).
const CLEANUP_TYPE = 'FirestoreCleanup';
const CLEANUP_PENDING = 'firestore.cleanup.pending';
const CLEANUP_DONE = 'firestore.cleanup.done';

/**
 * Removes the Firestore data of these sessions (session doc with its diary and
 * private/clinical notes, the live room with its lobby, module state) plus any
 * extra documents given ('patients/<uid>'). Every tree is listed first, a few
 * at a time, and all deletes then go out in shared 500-write commits, to keep
 * the number of Firestore calls (Workers caps them per request) low.
 *
 * Returns the roots that could not be removed ('session:<id>' or a document
 * path). Callers go on deleting the database rows and pass these to
 * recordFirestoreLeftovers, so the cleanup job can finish them later.
 */
export async function deleteSessionData(sessionIds: string[], extraDocs: string[] = []): Promise<string[]> {
  const db = adminDb();
  const roots = [...sessionIds.map((id) => `session:${id}`), ...extraDocs];
  const failed = new Set<string>();
  const namesOf = new Map<string, string[]>();
  await eachLimit(roots, 4, async (root) => {
    try {
      if (root.startsWith('session:')) {
        const id = root.slice('session:'.length);
        const [a, b] = await Promise.all([
          db.treeNames(db.collection('sessions').doc(id)),
          db.treeNames(db.collection('liveSessions').doc(id)),
        ]);
        namesOf.set(root, [...a, ...b, ...MODULE_STATE_IDS.map((m) => db.doc(`moduleStates/${id}_${m}`).name)]);
      } else {
        namesOf.set(root, await db.treeNames(db.doc(root)));
      }
    } catch (e: any) {
      failed.add(root);
      console.error(`[delete] could not list Firestore data of ${root}:`, e?.message || e);
    }
  });

  // Shared commits; a failed commit marks every root it carried as failed.
  const batch: { name: string; root: string }[] = [];
  for (const [root, names] of namesOf) for (const name of names) batch.push({ name, root });
  for (let i = 0; i < batch.length; i += 500) {
    const chunk = batch.slice(i, i + 500);
    try {
      await db.deleteNames(chunk.map((c) => c.name));
    } catch (e: any) {
      for (const c of chunk) failed.add(c.root);
      console.error('[delete] a Firestore delete commit failed:', e?.message || e);
    }
  }
  return [...failed];
}

/** Records Firestore data that couldn't be removed, for retryFirestoreCleanup. */
export async function recordFirestoreLeftovers(roots: string[]) {
  if (!roots.length) return;
  await prisma.auditLog
    .createMany({ data: roots.map((root) => ({ actorUid: 'system', action: CLEANUP_PENDING, targetType: CLEANUP_TYPE, targetId: root })) })
    .catch((e) => console.error('[delete] could not record leftover Firestore data:', e?.message || e, roots.slice(0, 10)));
}

/** Daily: retries a few recorded leftovers; returns how many were cleared. */
export async function retryFirestoreCleanup(limit = 3): Promise<number> {
  const rows = await prisma.auditLog.groupBy({
    by: ['targetId', 'action'],
    where: { targetType: CLEANUP_TYPE, action: { in: [CLEANUP_PENDING, CLEANUP_DONE] } },
  });
  const done = new Set(rows.filter((r) => r.action === CLEANUP_DONE).map((r) => r.targetId));
  const pending = [...new Set(rows.filter((r) => r.action === CLEANUP_PENDING && r.targetId && !done.has(r.targetId)).map((r) => r.targetId!))].slice(0, limit);
  if (!pending.length) return 0;
  const sessionIds = pending.filter((r) => r.startsWith('session:')).map((r) => r.slice('session:'.length));
  const failed = new Set(await deleteSessionData(sessionIds, pending.filter((r) => !r.startsWith('session:'))));
  const cleared = pending.filter((r) => !failed.has(r));
  if (cleared.length) {
    await prisma.auditLog.createMany({ data: cleared.map((root) => ({ actorUid: 'system', action: CLEANUP_DONE, targetType: CLEANUP_TYPE, targetId: root })) });
  }
  return cleared.length;
}

const isPlaceholder = (userId: string) => userId.startsWith('client:') || userId.startsWith('guest:');

export async function deleteAccount(uid: string) {
  const [user, therapist] = await Promise.all([
    prisma.user.findUnique({ where: { id: uid }, select: { id: true, client: { select: { id: true } } } }),
    therapistForUser(uid, { id: true }),
  ]);
  if (!user && !therapist) return null;
  const therapistId = therapist?.id ?? null;

  // The therapist's clients: linked directly, seen in a session, or joined from an invite.
  let removedClients: { id: string; userId: string }[] = [];
  if (therapistId) {
    const [sessionClients, inviteClients] = await Promise.all([
      prisma.session.groupBy({ by: ['clientId'], where: { therapistId } }),
      prisma.invite.findMany({ where: { therapistId, claimedClientId: { not: null } }, select: { claimedClientId: true } }),
    ]);
    const ids = [...sessionClients.map((s) => s.clientId), ...inviteClients.map((i) => i.claimedClientId!)];
    const candidates = await prisma.profileClient.findMany({
      where: { OR: [{ therapistId }, { id: { in: ids } }] },
      select: { id: true, userId: true },
    });
    // A placeholder that also had sessions with someone else stays.
    const shared = new Set(
      (
        await prisma.session.groupBy({
          by: ['clientId'],
          where: { clientId: { in: candidates.map((c) => c.id) }, therapistId: { not: therapistId } },
        })
      ).map((s) => s.clientId)
    );
    removedClients = candidates.filter((c) => isPlaceholder(c.userId) && !shared.has(c.id));
  }
  const clientIds = [...removedClients.map((c) => c.id), ...(user?.client ? [user.client.id] : [])];

  const sessions = await prisma.session.findMany({
    where: { OR: [...(therapistId ? [{ therapistId }] : []), { clientId: { in: clientIds } }] },
    select: { id: true },
  });
  const sessionIds = sessions.map((s) => s.id);
  const counts = {
    sessions: sessionIds.length,
    clients: removedClients.length,
    bookings: await prisma.booking.count({
      where: { OR: [...(therapistId ? [{ therapistId }] : []), { clientId: { in: clientIds } }] },
    }),
  };

  // 1. Firestore session data (transcripts, session diary, live-room docs,
  // the professional-only private/clinical doc, module state). Whatever can't
  // be removed now is recorded and retried by the daily cleanup job.
  const leftovers = await deleteSessionData(sessionIds);

  // 2. HIPAA database in one transaction. The app database rows go last,
  // inside it, so if they fail the HIPAA deletes roll back instead of leaving
  // a profile whose user is gone.
  await prisma.$transaction(async (tx) => {
    const byTherapist = therapistId ? [{ therapistId }] : [];
    await tx.riskFlag.deleteMany({ where: { OR: [...byTherapist, { sessionId: { in: sessionIds } }] } });
    await tx.booking.deleteMany({ where: { OR: [...byTherapist, { clientId: { in: clientIds } }] } });
    // Cascades session reports and therapist notes.
    await tx.session.deleteMany({ where: { id: { in: sessionIds } } });
    await tx.whatsAppMessage.deleteMany({ where: { OR: [...byTherapist, { clientId: { in: clientIds } }] } });
    if (therapistId) {
      await tx.invite.deleteMany({ where: { therapistId } });
      await tx.therapistNote.deleteMany({ where: { therapistId } });
      await tx.progressNote.deleteMany({ where: { therapistId } });
      await tx.progressReport.deleteMany({ where: { therapistId } });
      await tx.progressMetric.deleteMany({ where: { therapistId } });
      await tx.profileClient.updateMany({ where: { therapistId }, data: { therapistId: null } });
      // Uploaded documents for AI search (pgvector). The table may not exist in every environment.
      const [chunks] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT to_regclass('public.document_chunks') IS NOT NULL AS ok`;
      if (chunks?.ok) {
        await tx.$executeRaw`DELETE FROM document_chunks WHERE therapist_id IN (${therapistId}, ${uid})`;
      }
    }
    await tx.supportTicket.deleteMany({ where: { userId: uid } });
    // Deleting a User cascades its client profile and that client's progress records.
    await tx.user.deleteMany({ where: { id: { in: [uid, ...removedClients.map((c) => c.userId)] } } });

    // Cascades subscriptions, requests, usage and personal coupons.
    await appDb.$transaction([
      appDb.profileTherapist.deleteMany({ where: { userId: uid } }),
      appDb.profileAdmin.deleteMany({ where: { userId: uid } }),
    ]);
  }, { timeout: 60_000 });

  await recordFirestoreLeftovers(leftovers);
  return { ...counts, warnings: leftovers.map((r) => `${r}: Firestore data left for the daily cleanup to retry`) };
}
