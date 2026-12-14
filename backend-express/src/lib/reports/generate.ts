import { callAIService } from '@/lib/ai-service'
import { prisma } from '@/lib/core/db'
import { logError } from '@/lib/http/apiError'
import { getReportInputs, getReportStats, saveReportStats } from './session-data'
import {
  computeReportStats, snapshotOf,
  type MeasureStat, type ReportStats, type SessionSnapshot, type StatsContext,
} from './stats'

// The end-of-session report. The session data and the statistics stay here; the
// AI service (ai/report) writes the narrative from that data.

export interface ReportClient {
  name: string
  age?: number
  conditions?: string[]
  sessionNumber?: number
}

export interface GeneratedReport {
  content: string
  model: string
  stats: ReportStats
}

/** Earlier sessions shown next to this one in the quantitative section. */
const HISTORY_SESSIONS = 4

// Session timing, the progress measures recorded in this session, and the
// client's earlier sessions (with this therapist) that have saved stats.
// Each part is best-effort: a failure leaves it out, never blocks the report.
async function statsContext(sessionId: string): Promise<StatsContext> {
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    select: { therapistId: true, clientId: true, scheduledAt: true, startedAt: true, endedAt: true },
  })
  if (!session) return {}

  const measures = await prisma.progressMetric.findMany({
    where: { sessionId, clientId: session.clientId, therapistId: session.therapistId },
    select: { metricType: true, value: true, unit: true },
    orderBy: { recordedAt: 'asc' },
    take: 50,
  }).then((rows) => rows.map((r): MeasureStat => ({ metricType: r.metricType, value: r.value, unit: r.unit ?? null })))
    .catch((e) => { logError('report stats: measures', e); return [] as MeasureStat[] })

  const history = await prisma.session.findMany({
    where: {
      therapistId: session.therapistId,
      clientId: session.clientId,
      id: { not: sessionId },
      scheduledAt: { lt: session.scheduledAt },
      report: { isNot: null },
    },
    select: { id: true, scheduledAt: true, startedAt: true },
    orderBy: { scheduledAt: 'desc' },
    take: HISTORY_SESSIONS,
  }).then(async (rows) => {
    const snaps = await Promise.all(rows.map(async (r) => {
      const stats = (await getReportStats(r.id)) as ReportStats | null
      return stats && stats.talk ? snapshotOf(stats, r.id, r.startedAt ?? r.scheduledAt) : null
    }))
    return snaps.filter((s): s is SessionSnapshot => s !== null).reverse()
  }).catch((e) => { logError('report stats: history', e); return [] as SessionSnapshot[] })

  return {
    session: { scheduledAt: session.scheduledAt, startedAt: session.startedAt, endedAt: session.endedAt },
    measures,
    history,
  }
}

export async function generateSessionReport(
  sessionId: string,
  client: ReportClient,
  opts: { timeoutMs?: number } = {}
): Promise<GeneratedReport> {
  const [inputs, ctx] = await Promise.all([
    getReportInputs(sessionId),
    statsContext(sessionId).catch((e) => { logError('report stats: context', e); return {} as StatsContext }),
  ])

  // Computed from the same inputs the narrative uses, and saved now because the
  // transcript behind them is purged 24h after the session.
  const stats = computeReportStats(inputs, ctx)
  await saveReportStats(sessionId, stats)

  // Only the fields the report prompt reads.
  const { content, model } = await callAIService('report', sessionId, {
    client,
    inputs: {
      transcript: inputs.transcript.map(({ speaker, text }) => ({ speaker, text })),
      moduleEvents: inputs.moduleEvents.map(({ detail }) => ({ detail })),
      therapistNotes: inputs.therapistNotes.map(({ content }) => ({ content })),
      callPlan: inputs.callPlan ?? null,
    },
  }, opts)
  return { content, model, stats }
}
