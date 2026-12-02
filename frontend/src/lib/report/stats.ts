// Session statistics derived from the same inputs the narrative report uses.
//
// WHY THESE ARE COMPUTED AND STORED AT GENERATION TIME
// Transcripts are deleted 24 hours after the session (see
// src/app/api/cleanup-transcripts/route.ts). Anything derived from the
// transcript therefore has to be calculated while it still exists and saved
// alongside the report — computing on read would silently return zeros for
// every session older than a day.
//
// Every figure here is measured from real session data. Nothing is estimated or
// inferred: if the transcript was never captured (consent declined, or STT off)
// the transcript block is marked `captured: false` and the UI says so rather
// than drawing an empty chart.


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

export interface ReportStats {
  version: 1
  computedAt: string
  /** Session length in minutes inferred from transcript timing; null if unknown. */
  durationMinutes: number | null
  talk: TalkStats
  /** Words per minute of session time, per speaker. Empty when no transcript. */
  timeline: TimelineBucket[]
  activities: ActivityStat[]
  activityTotal: number
  noteCount: number
}



