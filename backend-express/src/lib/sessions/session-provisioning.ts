import { FieldValue } from '@/lib/core/firestore'
import { adminDb } from '@/lib/core/firebaseAdmin'
import { appDb, prisma } from '@/lib/core/db'
import { closeRoom } from '@/lib/sessions/livekit-room'

/**
 * Server-side provisioning of a session's Firestore documents.
 *
 * WHY THIS EXISTS
 * Firestore security rules cannot see Postgres, where session entitlement
 * actually lives (`Session.therapistId` / `Session.clientId`). So the rules
 * authorise against `liveSessions/{id}.allowedUids`, and this module is the
 * ONLY thing permitted to write that field — with the service account, which bypasses
 * rules.
 *
 * If a browser could write `allowedUids`, it would be granting itself access,
 * and the entire access model would be circular. Hence: clients may not create
 * `liveSessions` or `sessions` documents at all (see firestore.rules), and this
 * runs from the trusted server instead.
 *
 * Idempotent — safe to call on every join.
 */

export interface ProvisionResult {
  sessionId: string
  allowedUids: string[]
}

/**
 * Resolve the Firebase UIDs entitled to a session and mirror them into
 * Firestore, creating the `liveSessions` and `sessions` documents if absent.
 *
 * Note both profile tables key back to `User.id`, which IS the Firebase Auth
 * UID (see prisma/schema.prisma) — so `userId` is exactly what
 * `request.auth.uid` will hold.
 *
 * `opts.extraUids` adds one-off uids — used by the guest invite flow, where
 * the browser's anonymous Firebase uid is not the guest User row's id. On
 * re-provisioning, uids are UNIONED (not overwritten) so a guest rejoining
 * from a second device (a new anonymous uid) does not lose the first one.
 *
 * `opts.reopen` clears a stale `status: 'ended'` on the room. The therapist's
 * browser writes that flag directly when ending a call, so if the matching
 * PATCH 'end' never reached the server, Postgres still has the session open
 * while every client joining it is immediately bounced out as "ended". Pass
 * it only when Postgres says the session is not COMPLETED/CANCELLED.
 */
export async function provisionSessionDocs(
  sessionId: string,
  opts?: { extraUids?: string[]; reopen?: boolean }
): Promise<ProvisionResult | null> {
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    include: { client: true },
  })
  if (!session) return null
  const therapist = await appDb.profileTherapist.findUnique({
    where: { id: session.therapistId },
    select: { userId: true },
  })

  const therapistUid = therapist?.userId ?? null
  // A finished session keeps only its therapist: the client and any guests lose
  // Firestore access to the room and the session record once it has ended
  // (see markSessionEnded), and re-provisioning must not hand it back.
  const ended = session.status === 'COMPLETED' || session.status === 'CANCELLED'
  const allowedUids = (ended
    ? [therapistUid]
    : [therapistUid, session.client.userId, ...(opts?.extraUids ?? [])]
  ).filter((uid): uid is string => typeof uid === 'string' && uid.length > 0)
  if (allowedUids.length === 0) return null

  const db = adminDb()

  const liveRef = db.collection('liveSessions').doc(sessionId)
  const liveSnap = await liveRef.get()

  if (!liveSnap.exists) {
    // First join: lay down the full room scaffold. This is the write the client
    // used to perform itself in ensureSessionExists().
    await liveRef.set({
      sessionId,
      allowedUids,
      // Server-only, like allowedUids. firestore.rules use it to tell the
      // session's own therapist from the other members (professional-only
      // data in sessions/{id}/private/clinical, the transcript).
      therapistUid,
      activeModuleId: null,
      therapistControl: false,
      participants: {},
      timestamps: {
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
    })
  } else {
    // Re-provision: assert entitlement ONLY. Touching activeModuleId,
    // participants or whiteboard state here would reset a call in progress —
    // the second participant joining must not kick the first out of a module.
    // Uids are unioned rather than replaced so guest rejoins from other
    // devices (new anonymous uids) keep earlier ones valid.
    await liveRef.update({
      allowedUids: ended ? allowedUids : FieldValue.arrayUnion(...allowedUids),
      therapistUid,
      'timestamps.updatedAt': FieldValue.serverTimestamp(),
      ...(opts?.reopen && liveSnap.get('status') === 'ended'
        ? { status: FieldValue.delete(), endedAt: FieldValue.delete() }
        : {}),
    })
  }

  // Create the durable record once. This runs on every start/end/guest-join, and
  // `set({ aiConsent: {} }, { merge: true })` REPLACES the whole aiConsent map
  // with an empty one (an empty map is a leaf in a merge), silently wiping any
  // consent already given and switching transcription off on every rejoin.
  const sessionRef = db.collection('sessions').doc(sessionId)
  const sessionSnap = await sessionRef.get()
  if (!sessionSnap.exists) {
    await sessionRef.set({
      sessionId,
      aiConsent: {},
      createdAt: new Date().toISOString(),
    })
  } else if (!sessionSnap.data()?.sessionId) {
    await sessionRef.set({ sessionId }, { merge: true })
  }

  return { sessionId, allowedUids }
}

/**
 * A private "open a module on its own" room: a liveSessions doc only this user
 * may use, with no Postgres session behind it. Admins use it to try modules
 * ('admin'), therapists to preview a module or run it with a client in person
 * ('therapist'). Reset on every call so each opening starts from a clean
 * module state. Returns the room's id.
 */
export async function provisionPreviewRoom(uid: string, kind: 'admin' | 'therapist' = 'admin'): Promise<string> {
  const sessionId = `${kind}-preview-${uid}`
  const db = adminDb()
  await db.collection('liveSessions').doc(sessionId).set({
    sessionId,
    allowedUids: [uid],
    therapistUid: uid,
    activeModuleId: null,
    therapistControl: false,
    participants: {},
    preview: true,
    timestamps: {
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    },
  })
  await db.collection('sessions').doc(sessionId).set({
    sessionId,
    aiConsent: {},
    preview: true,
    createdAt: new Date().toISOString(),
  })
  return sessionId
}

/**
 * Take one uid's access to the session away again (the therapist removed a
 * guest from the call): drop it from allowedUids and mark them offline.
 */
export async function revokeSessionUid(sessionId: string, uid: string): Promise<void> {
  await adminDb()
    .collection('liveSessions')
    .doc(sessionId)
    .update({
      allowedUids: FieldValue.arrayRemove(uid),
      [`participants.${uid}.isOnline`]: false,
      'timestamps.updatedAt': FieldValue.serverTimestamp(),
    })
}

const ENDED_NOTICE_MS = 1500

/**
 * Mark the room as ended in Firestore so every participant (including the
 * client on the other side of the call) learns the session is over, then take
 * everyone but the therapist out of `allowedUids`, which ends the client's and
 * guests' Firestore access to the room and the session record. Called from the
 * server on PATCH action 'end'; safe to call when the doc is absent.
 *
 * Two writes on purpose: the client's room listener must see `status: 'ended'`
 * (which closes their window) before it loses read access. Nothing the client
 * sees after the call reads Firestore: the session-ended screen reads
 * /api/sessions/{id} and the report reads /api/session-report.
 */
export async function markSessionEnded(sessionId: string): Promise<void> {
  try {
    await adminDb().collection('liveSessions').doc(sessionId).set(
      {
        status: 'ended',
        endedAt: new Date().toISOString(),
        // Nested, not 'timestamps.updatedAt': set() keys are field names, so a
        // dotted key would create a top-level field with a dot in its name.
        timestamps: { updatedAt: new Date().toISOString() },
      },
      { merge: true }
    )
  } catch (e) {
    console.warn('[session-provisioning] markSessionEnded failed (non-fatal):', (e as Error).message)
    return
  }
  // Give the listeners a moment to receive the 'ended' snapshot first: a
  // listener that loses read access gets an error, not the last change.
  await new Promise((resolve) => setTimeout(resolve, ENDED_NOTICE_MS))
  await Promise.all([
    pruneToTherapist(sessionId).catch((e) => {
      console.warn('[session-provisioning] pruning allowedUids failed (non-fatal):', (e as Error).message)
    }),
    // Everyone has seen 'ended' by now: close the call so no old token can rejoin it.
    closeRoom(sessionId).catch((e) => {
      console.warn('[session-provisioning] closing the LiveKit room failed (non-fatal):', (e as Error).message)
    }),
  ])
}

/** Reduce a session's allowedUids to its therapist alone. */
export async function pruneToTherapist(sessionId: string): Promise<void> {
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { therapistId: true } })
  if (!session) return
  const therapist = await appDb.profileTherapist.findUnique({
    where: { id: session.therapistId },
    select: { userId: true },
  })
  const liveRef = adminDb().collection('liveSessions').doc(sessionId)
  const snap = await liveRef.get()
  if (!snap.exists) return
  await liveRef.update({
    allowedUids: therapist?.userId ? [therapist.userId] : [],
    ...(therapist?.userId ? { therapistUid: therapist.userId } : {}),
  })
}

/**
 * Take a uid out of every live room it is entitled to (account suspended or
 * removed). Firestore checks ID tokens, not account status, so without this a
 * suspended user keeps session access until their ID token expires (up to an
 * hour). A reactivated user is added back the next time a session is joined.
 */
export async function revokeUidFromAllSessions(uid: string): Promise<number> {
  const db = adminDb()
  const rooms = await db.collection('liveSessions').where('allowedUids', 'array-contains', uid).get()
  for (let i = 0; i < rooms.docs.length; i += 400) {
    const batch = db.batch()
    for (const room of rooms.docs.slice(i, i + 400)) {
      batch.update(room.ref, { allowedUids: FieldValue.arrayRemove(uid) })
    }
    await batch.commit()
  }
  return rooms.size
}
