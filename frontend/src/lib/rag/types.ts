export interface TranscriptChunk {
  text: string
  speaker: 'therapist' | 'client' | 'unknown'
  timestamp: number
  sessionMinute: number
  isFinal: boolean
}


export interface AIInsight {
  emotions: string[]
  summary: string
  steps: string[]
  module: string
  /** Retrieved module-report excerpts, separate from AI-generated summary/steps. */
  moduleEvidence?: Array<{
    moduleId: string
    moduleName: string
    section: string
    text: string
    score: number | null
  }>
  historyStatus?: 'available' | 'empty' | 'unavailable' | 'partial'
  historyReason?: string | null
  historyUsed?: boolean
  historyReferences?: Array<Record<string, unknown>>
  participationIndicators?: {
    status: 'available' | 'unavailable'
    clientTurns: number
    clientWords: number
    therapistTurns: number
    windowMinutes: number
  }
  speechRate?: {
    status: 'available' | 'unavailable'
    wordsPerMinute: number | null
    clientWords: number
    clientTurns: number
    elapsedSeconds: number
    windowMinutes: number
  }
  /**
   * Camera-derived attention over the window, as the AI was given it
   * (lib/attention-scoring.ts AttentionSummary, checked by the server).
   */
  attentionIndicators?: {
    status: 'available' | 'unavailable'
    windowMinutes: number
    coveredSeconds?: number
    samples?: number
    meanScore?: number
    band?: 'low' | 'moderate' | 'high'
    facePresentPct?: number
    headForwardPct?: number | null
    gazeCentredPct?: number | null
    lookAwayEpisodes?: number
    prolongedEyeClosures?: number
    yawns?: number
    trend?: 'rising' | 'falling' | 'steady' | null
  }
  recommendationExplanation?: string
  riskAssessment?: { level: 'none' | 'watch' | 'urgent'; cue: string; detail: string }
  model?: string
  pipelineVersion?: string
  recommendationRecordId?: string | null
  riskFlag: boolean
  // Populated by the dedicated safety pass (the AI service, ai/copilot).
  riskLevel?: 'none' | 'watch' | 'urgent'
  riskDetail?: string
  generatedAt: number
  transcriptWindowMinutes: number
}
