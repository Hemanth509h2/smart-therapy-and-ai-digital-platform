import { adminDb } from '@/lib/core/firebaseAdmin'
import { background } from '@/lib/core/runtime'
import { BACKGROUND_TIMEOUT_MS } from '@/lib/ai-service'
import { clinicalRef } from '@/lib/sessions/clinical'

// Report generation runs as a background job: POST /api/session-report starts
// it and answers 202 at once, and the therapist's browser polls
// GET /api/session-report until the job is done. A report can take longer than
// a request may stay open (Vercel's maxDuration is 60s).
//
// The job's state is the `reportJob` field on the session's professional-only
// `sessions/{id}/private/clinical` doc (Firestore, written with the Admin SDK),
// so no database schema change is needed.

export type ReportJobStatus = 'pending' | 'done' | 'failed'

export interface ReportJob {
  status: ReportJobStatus
  startedAt: number
  finishedAt?: number
  error?: string
}

// A job still 'pending' after this long died with its process (a deploy, a
// crash, or the serverless function being stopped): report it as failed so the
// therapist can start it again instead of waiting forever.
const STALE_MS = BACKGROUND_TIMEOUT_MS + 30_000

function readJob(raw: unknown): ReportJob | null {
  if (!raw || typeof raw !== 'object') return null
  const j = raw as Record<string, unknown>
  if (j.status !== 'pending' && j.status !== 'done' && j.status !== 'failed') return null
  return {
    status: j.status,
    startedAt: Number(j.startedAt) || 0,
    ...(typeof j.finishedAt === 'number' ? { finishedAt: j.finishedAt } : {}),
    ...(typeof j.error === 'string' ? { error: j.error } : {}),
  }
}

function withStaleCheck(job: ReportJob | null, now = Date.now()): ReportJob | null {
  if (job?.status === 'pending' && now - job.startedAt > STALE_MS) {
    return { ...job, status: 'failed', error: 'Generating the report took too long. Please try again.' }
  }
  return job
}

export async function getReportJob(sessionId: string): Promise<ReportJob | null> {
  const snap = await clinicalRef(sessionId).get()
  return withStaleCheck(readJob(snap.exists ? snap.data()?.reportJob : null))
}

/**
 * Mark a new job as pending, unless one is already running. Returns the job
 * that is now running and whether this call started it.
 */
export async function claimReportJob(sessionId: string): Promise<{ job: ReportJob; started: boolean }> {
  const ref = clinicalRef(sessionId)
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    const current = withStaleCheck(readJob(snap.exists ? snap.data()?.reportJob : null))
    if (current?.status === 'pending') return { job: current, started: false }
    const job: ReportJob = { status: 'pending', startedAt: Date.now() }
    tx.set(ref, { reportJob: job }, { merge: true })
    return { job, started: true }
  })
}

export async function finishReportJob(sessionId: string, result: { error?: string }): Promise<void> {
  const ref = clinicalRef(sessionId)
  const snap = await ref.get()
  const job = readJob(snap.exists ? snap.data()?.reportJob : null)
  await ref.set({
    reportJob: {
      status: result.error ? 'failed' : 'done',
      startedAt: job?.startedAt ?? Date.now(),
      finishedAt: Date.now(),
      ...(result.error ? { error: result.error } : {}),
    },
  }, { merge: true })
}

/**
 * Keep the serverless function alive until `promise` settles, where the host
 * supports it. On Vercel this is the same request-context hook that
 * `waitUntil` from @vercel/functions uses (not a dependency here); it still
 * cannot outlive the function's maxDuration, which is why a Vercel job's AI
 * timeout is the synchronous one (ai-service.ts). On a long-running server
 * (Docker) the process simply carries on, and this is a no-op.
 */
export function runInBackground(promise: Promise<unknown>): void {
  // Cloudflare Workers: the request's waitUntil (see lib/core/runtime.ts).
  background(promise)
  const ctx = (globalThis as Record<symbol, { get?: () => { waitUntil?: (p: Promise<unknown>) => void } } | undefined>)[
    Symbol.for('@vercel/request-context')
  ]
  try {
    ctx?.get?.()?.waitUntil?.(promise)
  } catch {
    // Not on Vercel, or its context API changed: the job still runs.
  }
}
