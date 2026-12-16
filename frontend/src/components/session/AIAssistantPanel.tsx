'use client'
import { Activity, Gauge, AudioLines, Eye, Sparkles, Lock } from 'lucide-react'
import type { AIInsight } from '@/lib/rag/types'
import { GLASS } from './roomTheme'
import RiskAlert from './RiskAlert'
import { useReducedMotion } from 'motion/react'
import PanelShell from './PanelShell'
import { moduleName } from '@/lib/modules'

// Live AI insight view — distinct from the AI Notes editor.
//
// No new data plumbing: `insight` is the exact same `sessions/{id}.aiInsight`
// document the page already subscribes to for the AI Copilot, and
// `onLaunchModule` is the same launch handler AIInsightBar used. This component
// only re-skins that data into the card layout.
export default function AIAssistantPanel({
  insight,
  live,
  analyseLoading,
  analyseDisabled,
  onAnalyse,
  onLaunchModule,
  onClose,
}: {
  insight: AIInsight | null
  live: boolean
  analyseLoading: boolean
  analyseDisabled: boolean
  onAnalyse: () => void
  onLaunchModule: (moduleSlug: string) => void
  onClose: () => void
}) {
  const reduceMotion = useReducedMotion()
  // Emotion tags → "Emotional Tone"; steps/summary → the other rows.
  const emotionalTone = insight?.emotions?.length
    ? insight.emotions.join(', ')
    : '—'
  const participation = insight?.participationIndicators
  const speechRate = insight?.speechRate
  const selectedModuleEvidence = insight?.moduleEvidence?.filter((evidence) => evidence.moduleId === insight.module)

  const rows: Array<{ icon: React.ReactNode; label: string; value: React.ReactNode }> = [
    { icon: <Activity size={13} />, label: 'Emotional Tone', value: emotionalTone },
    {
      icon: <Gauge size={13} />,
      label: 'Participation indicators',
      value: !insight
        ? 'Not analyzed'
        : participation?.status === 'available'
        ? `${participation.clientTurns} client turns · ${participation.clientWords} words`
        : 'Unavailable · insufficient or incomplete transcript',
    },
    {
      icon: <AudioLines size={13} />,
      label: 'Client speech rate',
      value: !insight
        ? 'Not analyzed'
        : speechRate?.status === 'available' && speechRate.wordsPerMinute !== null
        ? `${speechRate.wordsPerMinute} words/min · ${speechRate.windowMinutes} min window`
        : 'Unavailable · insufficient or incomplete transcript',
    },
    {
      icon: <Eye size={13} />,
      label: 'Visual attention',
      value: !insight
        ? 'Not analyzed'
        : attentionText(insight.attentionIndicators),
    },
    {
      icon: <Sparkles size={13} />,
      label: 'Recommendations',
      value: insight?.module ? (
        <button
          onClick={() => onLaunchModule(insight.module)}
          style={{
            padding: '3px 10px',
            borderRadius: 12,
            border: `1px solid ${GLASS.accentInk}40`,
            background: GLASS.accent,
            color: GLASS.accentInk,
            fontSize: 10,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          {moduleName(insight.module)} →
        </button>
      ) : (
        '—'
      ),
    },
  ]

  return (
    <PanelShell title="AI Assistant" onClose={onClose}>
      <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {/* AI Session Insights card */}
        <div
          style={{
            background: GLASS.fill,
            border: `1px solid ${GLASS.fillBorder}`,
            borderRadius: 14,
            padding: 14,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: GLASS.ink, flex: 1 }}>
              AI Session Insights
            </span>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '2px 9px',
                borderRadius: 20,
                background: live ? 'rgba(76,175,134,0.18)' : GLASS.fill,
                border: `1px solid ${live ? 'rgba(76,175,134,0.45)' : GLASS.fillBorder}`,
                fontSize: 9,
                fontWeight: 600,
                color: live ? '#4caf86' : GLASS.inkFaint,
              }}
            >
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: '50%',
                  background: live ? '#4caf86' : GLASS.inkFaint,
                  animation: live && !reduceMotion ? 'pulse 1.4s ease infinite' : 'none',
                }}
              />
              Live
            </span>
          </div>

          <p style={{ fontSize: 11, color: GLASS.inkMuted, lineHeight: 1.55, marginBottom: 12 }}>
            AI is analysing session in real-time and generating insights to support therapy
            progress.
          </p>

          {insight?.riskFlag && <RiskAlert />}

          {/* Insight rows */}
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {rows.map((r, i) => (
              <div
                key={r.label}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 9,
                  padding: '9px 0',
                  borderTop: i === 0 ? 'none' : `1px solid ${GLASS.fillBorder}`,
                }}
              >
                <span style={{ color: GLASS.accent, display: 'flex', flexShrink: 0 }}>{r.icon}</span>
                <span style={{ fontSize: 11, color: GLASS.inkMuted, flex: 1 }}>{r.label}</span>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    color: GLASS.ink,
                    textAlign: 'right',
                    maxWidth: 190,
                  }}
                >
                  {r.value}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Narrative summary + suggested steps (existing copilot payload) */}
        {insight && (
          <div
            style={{
              background: GLASS.fill,
              border: `1px solid ${GLASS.fillBorder}`,
              borderRadius: 14,
              padding: 14,
            }}
          >
            <div style={{ fontSize: 11, fontWeight: 600, color: GLASS.ink, marginBottom: 6 }}>
              AI-generated session summary
            </div>
            <p style={{ fontSize: 11, color: GLASS.inkMuted, lineHeight: 1.6, fontStyle: 'italic' }}>
              {insight.summary}
            </p>
            {insight.module && insight.recommendationExplanation && (
              <div style={{ marginTop: 8 }}>
                <div style={{ fontSize: 10, fontWeight: 600, color: GLASS.inkMuted, marginBottom: 3 }}>AI-generated recommendation explanation</div>
                <div style={{ fontSize: 11, color: GLASS.inkMuted, lineHeight: 1.5 }}>{insight.recommendationExplanation}</div>
              </div>
            )}
            {insight.steps?.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <div style={{ fontSize: 10, fontWeight: 600, color: GLASS.inkMuted, marginBottom: 5 }}>AI-generated next steps</div>
                {insight.steps.map((step, i) => (
                  <div key={i} style={{ display: 'flex', gap: 7, marginBottom: 5 }}>
                    <span style={{ fontSize: 10, color: GLASS.accent, flexShrink: 0 }}>{i + 1}.</span>
                    <span style={{ fontSize: 11, color: GLASS.inkMuted, lineHeight: 1.5 }}>{step}</span>
                  </div>
                ))}
              </div>
            )}
            {insight.historyStatus && (
              <div style={{ marginTop: 9, fontSize: 10, color: insight.historyStatus === 'unavailable' || insight.historyStatus === 'partial' ? '#f5b041' : GLASS.inkMuted }}>
                {insight.historyStatus === 'available' ? 'Prior records were considered.' :
                  insight.historyStatus === 'empty' ? 'No prior records were found.' :
                    insight.historyStatus === 'partial' ? 'Some historical sources could not be retrieved; only the available records were considered.' :
                      'Prior records could not be retrieved. This analysis used current-session information only.'}
              </div>
            )}
            {insight.recommendationRecordId && (
              <div style={{ marginTop: 7, fontSize: 9, color: GLASS.inkFaint, fontFamily: 'monospace', overflowWrap: 'anywhere' }}>
                Recommendation trace · {insight.recommendationRecordId}
              </div>
            )}
            {insight.module && (
              <div style={{ marginTop: 12, paddingTop: 10, borderTop: `1px solid ${GLASS.fillBorder}` }}>
                <div style={{ fontSize: 10, fontWeight: 600, color: GLASS.ink, marginBottom: 6 }}>Retrieved clinical report evidence</div>
                {selectedModuleEvidence?.length ? (
                  <div style={{ display: 'grid', gap: 8 }}>
                    {selectedModuleEvidence.slice(0, 6).map((evidence, i) => (
                      <div key={`${evidence.moduleId}-${evidence.section}-${i}`}>
                        <div style={{ fontSize: 10, fontWeight: 600, color: GLASS.inkMuted }}>{evidence.moduleName} · {evidence.section}</div>
                        <div style={{ fontSize: 10, color: GLASS.inkMuted, lineHeight: 1.5 }}>{evidence.text}</div>
                      </div>
                    ))}
                  </div>
                ) : <div style={{ fontSize: 10, color: GLASS.inkMuted }}>No module report excerpts were retrieved; the recommendation is AI-generated without report evidence.</div>}
              </div>
            )}
          </div>
        )}

        {/* Analyse trigger — same handler the old AI Copilot toolbar button used */}
        <button
          onClick={onAnalyse}
          disabled={analyseDisabled}
          title={analyseDisabled ? 'Both parties must consent first' : 'Analyse session now'}
          style={{
            padding: '9px 0',
            borderRadius: 12,
            border: `1px solid ${GLASS.accentInk}40`,
            background: GLASS.accent,
            color: GLASS.accentInk,
            fontSize: 11,
            fontWeight: 600,
            cursor: analyseDisabled ? 'not-allowed' : 'pointer',
            opacity: analyseDisabled ? 0.45 : 1,
          }}
        >
          {analyseLoading ? 'Analysing…' : insight ? 'Refresh insights' : 'Analyse session'}
        </button>

        {/* Footer note */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 10,
            color: GLASS.inkFaint,
            justifyContent: 'center',
          }}
        >
          <Lock size={10} />
          Shown only to you. AI can be wrong, so review before acting.
        </div>
        <div style={{ fontSize: 9, color: GLASS.inkFaint, textAlign: 'center', lineHeight: 1.4 }}>
          Transcript observations, not a clinical engagement rating. Participation needs 2 client turns and 10 words. Speech rate includes pauses and needs 3 turns, 20 words, and 30 seconds; transcription may be incomplete.
        </div>
      </div>
    </PanelShell>
  )
}

/** One line for the camera-derived attention the analysis used. */
export function attentionText(a: AIInsight['attentionIndicators']): string {
  if (a?.status !== 'available' || typeof a.meanScore !== 'number') {
    return 'Unavailable · camera analysis off or too little video'
  }
  const band = a.band === 'high' ? 'high' : a.band === 'low' ? 'low' : 'moderate'
  const parts = [`${a.meanScore}/100 · ${band}`]
  if (typeof a.gazeCentredPct === 'number') parts.push(`eyes on screen ${a.gazeCentredPct}%`)
  if (a.trend === 'rising' || a.trend === 'falling') parts.push(a.trend)
  return parts.join(' · ')
}
