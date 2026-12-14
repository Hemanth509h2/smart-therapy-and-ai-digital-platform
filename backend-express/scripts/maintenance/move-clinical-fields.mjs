// One-off: moves professional-only fields off `sessions/{id}` into
// `sessions/{id}/private/clinical`, and backfills `liveSessions/{id}.therapistUid`.
//
// WHY: `sessions/{id}` is readable by every session member, including the
// client and admitted guests, so the therapist's in-call notes, the call plan,
// the copilot's insight and its risk assessments (copilotEvents) were readable
// by the client. The new firestore.rules let only the session's own therapist
// read `private/clinical` (see backend-express/src/lib/sessions/clinical.ts).
//
// For each sessions/{id} document carrying any of the fields below, in one
// batch per document: arrays are merged into the private doc (arrayUnion, so a
// note written there after the deploy is kept), other fields are copied unless
// the private doc already has a newer value, and the fields are then deleted
// from the parent.
//
// Also sets liveSessions/{id}.therapistUid (from Postgres) where missing; the
// rules use it to recognise the session's own therapist. Without it they fall
// back to the THERAPIST/ADMIN role claim of a session member.
//
// ORDER: deploy the backend + frontend + firestore.rules first, then run this
// straight away. Until it has run, old sessions still expose these fields to
// the client, and the therapist's in-call panels show only notes written after
// the deploy (reports and the copilot read both locations meanwhile).
//
// Idempotent: a document without the fields is skipped.
//
//   node --env-file=.env scripts/maintenance/move-clinical-fields.mjs [--dry-run]

import { initializeApp, cert } from 'firebase-admin/app'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'
import { PrismaClient } from '@prisma/client'
import { createRequire } from 'node:module'
// ES modules can't import '.prisma/app-client' by name; require() can.
const { PrismaClient: AppPrismaClient } = createRequire(import.meta.url)('.prisma/app-client')

const dryRun = process.argv.includes('--dry-run')

const ARRAY_FIELDS = ['therapistNotes', 'copilotEvents']
const VALUE_FIELDS = [
  'therapistNotesLastUpdated',
  'callPlan',
  'aiInsight',
  'aiInsightGeneratedAt',
  'copilotEventsLastUpdated',
  'reportStats',
]
const FIELDS = [...ARRAY_FIELDS, ...VALUE_FIELDS]

// Same rules as src/lib/core/firebaseKey.ts: the key may be whole in
// FIREBASE_PRIVATE_KEY or split across FIREBASE_PRIVATE_KEY_1, _2, ...
function firebasePrivateKey() {
  const unquote = (v) => v.trim().replace(/^["']|["']$/g, '')
  let raw = process.env.FIREBASE_PRIVATE_KEY ? unquote(process.env.FIREBASE_PRIVATE_KEY) : ''
  if (!raw) {
    for (let i = 1; process.env[`FIREBASE_PRIVATE_KEY_${i}`]; i++) {
      raw += unquote(process.env[`FIREBASE_PRIVATE_KEY_${i}`])
    }
  }
  if (!raw) return undefined
  const body = raw
    .replace(/\\r|\\n/g, '')
    .replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '')
    .replace(/[^A-Za-z0-9+/=]/g, '')
  const lines = body.match(/.{1,64}/g) ?? []
  return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`
}

const app = initializeApp({
  credential: cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: firebasePrivateKey(),
  }),
})
const db = getFirestore(app)
const prisma = new PrismaClient() // HIPAA database (DATABASE_URL_2): sessions
const appDb = new AppPrismaClient() // app database (DATABASE_URL): therapist profiles

// ── 1. sessions/{id} → sessions/{id}/private/clinical ─────────────────────────
const sessions = await db.collection('sessions').get()
console.log(`${sessions.size} session documents${dryRun ? ' (dry run)' : ''}`)

let moved = 0
let clean = 0
for (const snap of sessions.docs) {
  const d = snap.data()
  const present = FIELDS.filter((f) => d[f] !== undefined)
  if (present.length === 0) {
    clean++
    continue
  }
  const privRef = snap.ref.collection('private').doc('clinical')
  const priv = (await privRef.get()).data() ?? {}

  const update = {}
  for (const f of ARRAY_FIELDS) {
    if (Array.isArray(d[f]) && d[f].length) update[f] = FieldValue.arrayUnion(...d[f])
  }
  for (const f of VALUE_FIELDS) {
    // A value written to the private doc after the deploy is newer: keep it.
    if (d[f] !== undefined && priv[f] === undefined) update[f] = d[f]
  }
  const removal = Object.fromEntries(present.map((f) => [f, FieldValue.delete()]))

  console.log(`  ${snap.id}: moving ${present.join(', ')}`)
  if (!dryRun) {
    const batch = db.batch()
    if (Object.keys(update).length) batch.set(privRef, update, { merge: true })
    batch.update(snap.ref, removal)
    await batch.commit()
  }
  moved++
}
console.log(`sessions: ${moved} moved, ${clean} had nothing to move`)

// ── 2. liveSessions/{id}.therapistUid ────────────────────────────────────────
const rooms = await db.collection('liveSessions').get()
let backfilled = 0
let skipped = 0
for (const room of rooms.docs) {
  if (room.get('therapistUid')) continue
  if (room.get('preview')) {
    // A private preview room: its only member is its owner.
    const uids = room.get('allowedUids') ?? []
    if (uids.length === 1) {
      if (!dryRun) await room.ref.update({ therapistUid: uids[0] })
      backfilled++
    } else skipped++
    continue
  }
  const session = await prisma.session.findUnique({ where: { id: room.id }, select: { therapistId: true } })
  if (!session) {
    skipped++
    continue
  }
  const therapist = await appDb.profileTherapist.findUnique({
    where: { id: session.therapistId },
    select: { userId: true },
  })
  if (!therapist?.userId) {
    skipped++
    continue
  }
  if (!dryRun) await room.ref.update({ therapistUid: therapist.userId })
  backfilled++
}
console.log(`liveSessions: therapistUid set on ${backfilled}, ${skipped} skipped (no session/therapist found)`)

await prisma.$disconnect()
await appDb.$disconnect()
