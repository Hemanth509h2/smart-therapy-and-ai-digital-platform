import { adminDb } from '@/lib/core/firebaseAdmin'

// Waiting room for guests who join through an invite link. They wait here until
// the therapist admits them; only then are they added to the session's
// allowedUids (Firestore access) and given a LiveKit token.
//
// Stored at liveSessions/{sessionId}/lobby/{uid}. No security rule matches that
// path, so browsers can neither read nor write it: only the server (Admin SDK)
// does, which is what stops a guest from admitting themselves.

// 'removed': admitted, then taken out of the call by the therapist.
export type LobbyStatus = 'waiting' | 'admitted' | 'denied' | 'removed'

export interface LobbyEntry {
  uid: string
  name: string
  status: LobbyStatus
  requestedAt: string
  lastSeen: string
}

// The guest's page knocks every few seconds and says so when it closes (see
// markLobbyLeft). This is the fallback for when that message never arrives
// (crash, lost connection): anyone not seen for this long is no longer shown to
// the therapist. Generous because a browser throttles timers in a background tab
// to about once a minute, and a guest waiting in another tab must not vanish from
// the therapist's list.
const STALE_MS = 75_000
// A waiting guest knocks every 3s, but lastSeen only needs to be far fresher
// than STALE_MS, so most knocks skip the Firestore write.
const TOUCH_EVERY_MS = 10_000

function entryRef(sessionId: string, uid: string) {
  return adminDb().collection('liveSessions').doc(sessionId).collection('lobby').doc(uid)
}

export async function getLobbyEntry(sessionId: string, uid: string): Promise<LobbyEntry | null> {
  const snap = await entryRef(sessionId, uid).get()
  return snap.exists ? (snap.data() as LobbyEntry) : null
}

export async function createLobbyEntry(sessionId: string, uid: string, name: string): Promise<void> {
  const now = new Date().toISOString()
  await entryRef(sessionId, uid).set({ uid, name, status: 'waiting', requestedAt: now, lastSeen: now })
}

export async function touchLobbyEntry(sessionId: string, entry: LobbyEntry): Promise<void> {
  if (Date.now() - Date.parse(entry.lastSeen) < TOUCH_EVERY_MS) return
  await entryRef(sessionId, entry.uid).update({ lastSeen: new Date().toISOString() })
}

// The guest closed or left the page: hide them from the therapist right away.
// Their status is kept, and the next knock refreshes lastSeen, so reloading the
// page or coming back to it shows them again.
export async function markLobbyLeft(sessionId: string, uid: string): Promise<void> {
  await entryRef(sessionId, uid).update({ lastSeen: new Date(0).toISOString() })
}

export function isLobbyEntryGone(entry: LobbyEntry): boolean {
  return Date.now() - Date.parse(entry.lastSeen) > STALE_MS
}

export async function setLobbyStatus(sessionId: string, uid: string, status: LobbyStatus): Promise<void> {
  await entryRef(sessionId, uid).update({ status })
}

type LobbyPerson = Pick<LobbyEntry, 'uid' | 'name' | 'requestedAt'>

// What the therapist's "Clients" panel shows: guests waiting to be let in, and
// admitted guests still in the call (still polling, so they can be removed).
export async function listLobby(sessionId: string): Promise<{ waiting: LobbyPerson[]; inCall: LobbyPerson[] }> {
  const snap = await adminDb()
    .collection('liveSessions')
    .doc(sessionId)
    .collection('lobby')
    .where('status', 'in', ['waiting', 'admitted'])
    .get()
  const live = snap.docs
    .map((d) => d.data() as LobbyEntry)
    .filter((e) => !isLobbyEntryGone(e))
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
  const pick = ({ uid, name, requestedAt }: LobbyEntry) => ({ uid, name, requestedAt })
  return {
    waiting: live.filter((e) => e.status === 'waiting').map(pick),
    inCall: live.filter((e) => e.status === 'admitted').map(pick),
  }
}
