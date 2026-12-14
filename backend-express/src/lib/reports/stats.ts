// Session statistics derived from the same inputs the narrative report uses.
//
// WHY THESE ARE COMPUTED AND STORED AT GENERATION TIME
// Transcripts are deleted 24 hours after the session (see
// src/routes/cleanup-transcripts.ts). Anything derived from the transcript
// therefore has to be calculated while it still exists and saved alongside the
// report — computing on read would silently return zeros for every session
// older than a day.
//
// Every figure here is measured from real session data. Nothing is estimated or
// inferred: if the transcript was never captured (consent declined, or STT off)
// the transcript block is marked `captured: false` and the UI says so rather
// than drawing an empty chart. A figure the data can't give is null, never 0.
//
// Version 2 adds session timing, conversation turns, per-module time and
// scores (from the structured `metrics` modules log, frontend
// lib/sessionEvents.ts), reported moods, call-plan progress, progress measures
// recorded in the session, and the client's earlier sessions for comparison.
// Every v2 field is optional in the type so v1 stats still read.
//
// The frontend keeps a copy of these types in frontend/src/lib/report/stats.ts.

import { moduleName } from '@/lib/modules/modules'
import type { ModuleEvent, ReportInputs } from './session-data'

export interface TalkStats {
  captured: boolean
  totalLines: number
  therapistLines: number
  clientLines: number
  therapistWords: number
  clientWords: number
  /** Client share of total words spoken, 0-100. null when nothing was captured. */
  clientSharePct: number | null
}

export interface TimelineBucket {
  minute: number
  therapistWords: number
  clientWords: number
}

export interface ActivityStat {
  module: string
  name: string
  count: number
}

export interface TimingStats {
  scheduledAt: string | null
  startedAt: string | null
  endedAt: string | null
  /** endedAt - startedAt, whole minutes. null unless both are known. */
  actualMinutes: number | null
  /** startedAt - scheduledAt, whole minutes; negative = started early. */
  lateStartMinutes: number | null
}

export interface ConversationStats {
  /** Consecutive lines by the same speaker count as one turn. */
  therapistTurns: number
  clientTurns: number
  avgClientWordsPerTurn: number | null
  longestClientTurnWords: number | null
  /** Minutes between the first and last speech in which nobody spoke. */
  silentMinutes: number
  /** Lines the transcript couldn't attribute to therapist or client. */
  unattributedLines: number
}

export interface ModuleStat {
  module: string
  name: string
  /** Activity events, not counting module opened/closed. */
  events: number
  /** Time the module was open; null when no open event was logged. */
  minutes: number | null
  /** Finished rounds, levels, stories... */
  completions: number
  /** Single answers marked right or wrong. */
  answers: { correct: number; total: number } | null
  /** 0-100: from answers, else the activity's own accuracy, else score/max. */
  accuracyPct: number | null
  bestScore: number | null
  errors: number | null
}

export interface MoodReport {
  /** Minute of the session; null when the start time is unknown. */
  minute: number | null
  module: string
  name: string
  mood: string
  when: 'before' | 'after' | 'check_in'
}

export interface CallPlanStats {
  tasksDone: number
  tasksTotal: number
}

export interface MeasureStat {
  metricType: string
  value: number
  unit: string | null
}

/** One session reduced to the figures compared across sessions. */
export interface SessionSnapshot {
  sessionId: string
  date: string | null
  minutes: number | null
  clientSharePct: number | null
  activityEvents: number
  /** module id -> accuracy 0-100, for modules that had one. */
  moduleAccuracy: Record<string, number>
}

export interface ReportStats {
  version: 1 | 2
  computedAt: string
  /** Minutes from the first to the last speech; null if no transcript. */
  durationMinutes: number | null
  talk: TalkStats
  /** Words per minute of session time, per speaker. Empty when no transcript. */
  timeline: TimelineBucket[]
  activities: ActivityStat[]
  activityTotal: number
  noteCount: number
  // ---- v2 ----
  timing?: TimingStats
  conversation?: ConversationStats | null
  modules?: ModuleStat[]
  moods?: MoodReport[]
  callPlan?: CallPlanStats | null
  measures?: MeasureStat[]
  /** The client's earlier sessions with this therapist, oldest first. */
  history?: SessionSnapshot[]
}

export interface StatsContext {
  session?: { scheduledAt?: Date | null; startedAt?: Date | null; endedAt?: Date | null }
  measures?: MeasureStat[]
  history?: SessionSnapshot[]
}

/** Not activities: they only mark when a module was on screen. */
const MARKER_TYPES = new Set(['module_opened', 'module_closed'])

/** Event types that mean a round, level or task was finished. */
const COMPLETION_TYPES = new Set([
  'completed', 'module_completed', 'activity_completed', 'level_completed', 'story_completed',
  'quest_completed', 'build_completed', 'program_completed', 'purchase_completed',
  'maze_solved', 'game_over', 'practice_summary',
])

const MOOD_WHEN = new Set(['before', 'after', 'check_in'])

function countWords(s: string): number {
  const t = (s ?? '').trim()
  if (!t) return 0
  return t.split(/\s+/).length
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function iso(d: Date | null | undefined): string | null {
  return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null
}

function pct(part: number, whole: number): number {
  return Math.round((part / whole) * 100)
}

/**
 * Collapse the timeline to at most `maxBuckets` columns so a 50-minute session
 * still renders legibly. Buckets stay whole minutes wide where possible.
 */
function compress(buckets: TimelineBucket[], maxBuckets = 20): TimelineBucket[] {
  if (buckets.length <= maxBuckets) return buckets
  const factor = Math.ceil(buckets.length / maxBuckets)
  const out: TimelineBucket[] = []
  for (let i = 0; i < buckets.length; i += factor) {
    const slice = buckets.slice(i, i + factor)
    out.push({
      minute: slice[0].minute,
      therapistWords: slice.reduce((a, b) => a + b.therapistWords, 0),
      clientWords: slice.reduce((a, b) => a + b.clientWords, 0),
    })
  }
  return out
}

function timingStats(session: StatsContext['session']): TimingStats {
  const scheduled = session?.scheduledAt ?? null
  const started = session?.startedAt ?? null
  const ended = session?.endedAt ?? null
  const minutesBetween = (a: Date | null, b: Date | null) =>
    a && b ? Math.round((b.getTime() - a.getTime()) / 60000) : null
  const actual = minutesBetween(started, ended)
  return {
    scheduledAt: iso(scheduled),
    startedAt: iso(started),
    endedAt: iso(ended),
    actualMinutes: actual != null && actual >= 0 ? actual : null,
    lateStartMinutes: minutesBetween(scheduled, started),
  }
}

function conversationStats(inputs: ReportInputs, timeline: TimelineBucket[]): ConversationStats | null {
  if (inputs.transcript.length === 0) return null
  let therapistTurns = 0
  let unattributed = 0
  const clientTurnWords: number[] = []
  let last: string | null = null
  for (const line of inputs.transcript) {
    const speaker = line.speaker === 'therapist' || line.speaker === 'client' ? line.speaker : null
    if (!speaker) {
      unattributed++
      continue
    }
    const words = countWords(line.text)
    if (speaker !== last) {
      if (speaker === 'therapist') therapistTurns++
      else clientTurnWords.push(0)
      last = speaker
    }
    if (speaker === 'client') clientTurnWords[clientTurnWords.length - 1] += words
  }
  const clientTotal = clientTurnWords.reduce((a, b) => a + b, 0)
  // Inside the talk span: the timeline starts at minute 0, so skip the quiet
  // lead-in before the first speech.
  const firstSpoken = timeline.findIndex((b) => b.therapistWords + b.clientWords > 0)
  const silentMinutes = firstSpoken < 0
    ? 0
    : timeline.slice(firstSpoken).filter((b) => b.therapistWords + b.clientWords === 0).length
  return {
    therapistTurns,
    clientTurns: clientTurnWords.length,
    avgClientWordsPerTurn: clientTurnWords.length ? Math.round(clientTotal / clientTurnWords.length) : null,
    longestClientTurnWords: clientTurnWords.length ? Math.max(...clientTurnWords) : null,
    silentMinutes,
    unattributedLines: unattributed,
  }
}

/**
 * Minutes each module was on screen, from the therapist's module_opened /
 * module_closed events. Opening another module closes the current one; a
 * module still open at the end runs to `end`.
 */
function moduleMinutes(events: ModuleEvent[], end: number | null): Map<string, number> {
  const out = new Map<string, number>()
  let open: { module: string; at: number } | null = null
  const close = (at: number) => {
    if (!open) return
    const ms = Math.max(0, at - open.at)
    out.set(open.module, (out.get(open.module) ?? 0) + ms)
    open = null
  }
  for (const e of events) {
    if (e.type === 'module_opened') {
      close(e.timestamp)
      open = { module: e.module, at: e.timestamp }
    } else if (e.type === 'module_closed' && open?.module === e.module) {
      close(e.timestamp)
    }
  }
  if (open) {
    const lastSeen = events.length ? events[events.length - 1].timestamp : (open as { at: number }).at
    close(Math.max(end ?? lastSeen, lastSeen))
  }
  const minutes = new Map<string, number>()
  out.forEach((ms, m) => minutes.set(m, Math.round((ms / 60000) * 10) / 10))
  return minutes
}

function moduleStats(events: ModuleEvent[], end: number | null): ModuleStat[] {
  const minutes = moduleMinutes(events, end)
  const byModule = new Map<string, ModuleEvent[]>()
  for (const e of events) {
    const key = e.module || 'unknown'
    byModule.set(key, [...(byModule.get(key) ?? []), e])
  }
  const stats: ModuleStat[] = []
  byModule.forEach((list, module) => {
    const activity = list.filter((e) => !MARKER_TYPES.has(e.type))
    let correct = 0
    let answered = 0
    const ownAccuracy: number[] = []
    let scoreSum = 0
    let maxSum = 0
    let bestScore: number | null = null
    let errors: number | null = null
    for (const e of activity) {
      const m = e.metrics ?? {}
      if (typeof m.correct === 'boolean') {
        answered++
        if (m.correct) correct++
      }
      const acc = num(m.accuracyPct)
      if (acc != null) ownAccuracy.push(Math.min(100, Math.max(0, acc)))
      const score = num(m.score)
      const max = num(m.max)
      if (score != null) {
        bestScore = bestScore == null ? score : Math.max(bestScore, score)
        if (max != null && max > 0) {
          scoreSum += score
          maxSum += max
        }
      }
      const err = num(m.errors)
      if (err != null) errors = (errors ?? 0) + err
    }
    const accuracyPct = answered > 0
      ? pct(correct, answered)
      : ownAccuracy.length
        ? Math.round(ownAccuracy.reduce((a, b) => a + b, 0) / ownAccuracy.length)
        : maxSum > 0
          ? pct(scoreSum, maxSum)
          : null
    stats.push({
      module,
      name: moduleName(module),
      events: activity.length,
      minutes: minutes.has(module) ? minutes.get(module)! : null,
      completions: activity.filter((e) => COMPLETION_TYPES.has(e.type)).length,
      answers: answered > 0 ? { correct, total: answered } : null,
      accuracyPct,
      bestScore,
      errors,
    })
  })
  // Longest on screen first, then most active.
  return stats.sort((a, b) => (b.minutes ?? -1) - (a.minutes ?? -1) || b.events - a.events)
}

function moodReports(events: ModuleEvent[], start: number | null): MoodReport[] {
  const out: MoodReport[] = []
  for (const e of events) {
    const m = e.metrics
    if (!m || typeof m.mood !== 'string' || !m.mood.trim()) continue
    const when = MOOD_WHEN.has(m.moodWhen as string) ? (m.moodWhen as MoodReport['when']) : 'check_in'
    out.push({
      minute: start != null ? Math.max(0, Math.floor((e.timestamp - start) / 60000)) : null,
      module: e.module,
      name: moduleName(e.module),
      mood: m.mood.trim().slice(0, 60),
      when,
    })
  }
  return out
}

/** The figures compared across sessions. Works on v1 stats too. */
export function snapshotOf(stats: ReportStats, sessionId: string, date: Date | string | null): SessionSnapshot {
  const moduleAccuracy: Record<string, number> = {}
  for (const m of stats.modules ?? []) {
    if (m.accuracyPct != null) moduleAccuracy[m.module] = m.accuracyPct
  }
  const when = date instanceof Date ? iso(date) : date
  return {
    sessionId,
    date: when ?? null,
    minutes: stats.timing?.actualMinutes ?? stats.durationMinutes ?? null,
    clientSharePct: stats.talk?.clientSharePct ?? null,
    activityEvents: stats.activityTotal ?? 0,
    moduleAccuracy,
  }
}

export function computeReportStats(inputs: ReportInputs, ctx: StatsContext = {}): ReportStats {
  const { transcript, therapistNotes } = inputs
  const moduleEvents = [...inputs.moduleEvents].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
  const activityEvents = moduleEvents.filter((e) => !MARKER_TYPES.has(e.type))

  let therapistLines = 0
  let clientLines = 0
  let therapistWords = 0
  let clientWords = 0

  // minute -> words, built sparse then filled so quiet minutes show as gaps.
  const byMinute = new Map<number, { t: number; c: number }>()
  let maxMinute = 0

  for (const line of transcript) {
    const words = countWords(line.text)
    // `speaker` is 'therapist' | 'client' | 'unknown'; unknown counts toward
    // totals but is not attributed to either side.
    const isTherapist = line.speaker === 'therapist'
    const isClient = line.speaker === 'client'
    if (isTherapist) {
      therapistLines++
      therapistWords += words
    } else if (isClient) {
      clientLines++
      clientWords += words
    }

    const minute = Math.max(0, Math.floor(line.sessionMinute ?? 0))
    if (minute > maxMinute) maxMinute = minute
    const slot = byMinute.get(minute) ?? { t: 0, c: 0 }
    if (isTherapist) slot.t += words
    else if (isClient) slot.c += words
    byMinute.set(minute, slot)
  }

  const captured = transcript.length > 0
  const spokenWords = therapistWords + clientWords

  const timeline: TimelineBucket[] = []
  if (captured) {
    for (let m = 0; m <= maxMinute; m++) {
      const slot = byMinute.get(m) ?? { t: 0, c: 0 }
      timeline.push({ minute: m, therapistWords: slot.t, clientWords: slot.c })
    }
  }

  // Activity counts per module, most used first.
  const activityMap = new Map<string, number>()
  for (const e of activityEvents) {
    const key = e.module || 'unknown'
    activityMap.set(key, (activityMap.get(key) ?? 0) + 1)
  }
  // Array.from rather than spread: the project's TS target predates
  // downlevelIteration, so spreading a Map iterator does not compile.
  const activities: ActivityStat[] = Array.from(activityMap, ([module, count]) => ({
    module,
    name: moduleName(module),
    count,
  })).sort((a, b) => b.count - a.count)

  const timing = timingStats(ctx.session)
  const start = ctx.session?.startedAt?.getTime() ?? null
  const end = ctx.session?.endedAt?.getTime() ?? null

  const tasks = Array.isArray(inputs.callPlan?.tasks) ? inputs.callPlan!.tasks! : []

  return {
    version: 2,
    computedAt: new Date().toISOString(),
    // maxMinute is the last minute that had speech, so +1 gives elapsed minutes.
    durationMinutes: captured ? maxMinute + 1 : null,
    talk: {
      captured,
      totalLines: transcript.length,
      therapistLines,
      clientLines,
      therapistWords,
      clientWords,
      clientSharePct: spokenWords > 0 ? Math.round((clientWords / spokenWords) * 100) : null,
    },
    timeline: compress(timeline),
    activities,
    activityTotal: activityEvents.length,
    noteCount: therapistNotes.length,
    timing,
    conversation: conversationStats(inputs, timeline),
    modules: moduleStats(moduleEvents, end),
    moods: moodReports(moduleEvents, start),
    callPlan: tasks.length ? { tasksDone: tasks.filter((t) => t?.done).length, tasksTotal: tasks.length } : null,
    measures: ctx.measures ?? [],
    history: ctx.history ?? [],
  }
}
