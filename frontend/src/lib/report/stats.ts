// Session statistics derived from the same inputs the narrative report uses.
// A copy of the types in backend-express/src/lib/reports/stats.ts, where they
// are computed (and where the why lives). Keep the two in step.
//
// Every figure is measured from real session data, never estimated. Version 2
// fields are optional: reports generated before v2 only have the v1 ones.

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
