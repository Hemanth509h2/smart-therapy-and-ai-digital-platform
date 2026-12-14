// Renders session statistics as a self-contained HTML string.
//
// Returns HTML rather than JSX for the same reason reportMarkdownToHtml does:
// the print window is a separate document, so screen and print must share one
// renderer or they drift apart. Charts are hand-drawn inline SVG — no chart
// dependency, nothing to load, and it prints correctly because there is no
// canvas or client-side layout involved.

import type { ModuleStat, ReportStats } from '@/lib/report/stats'

const INK = '#2c3a35'
const MUTED = '#5b6b64'
const THERAPIST = '#4a7c6f'
const CLIENT = '#c8853f'
const RULE = '#e0e6e3'

function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Stat tile: a single headline number with a caption. */
function tile(value: string, label: string, sub?: string): string {
  return `<div class="sr-tile">
    <div class="sr-tile-v">${esc(value)}</div>
    <div class="sr-tile-l">${esc(label)}</div>
    ${sub ? `<div class="sr-tile-s">${esc(sub)}</div>` : ''}
  </div>`
}

/** Horizontal split bar showing who did the talking. */
function talkBar(therapistPct: number, clientPct: number): string {
  const w = 460
  const tW = Math.round((therapistPct / 100) * w)
  const cW = w - tW
  return `<svg class="sr-svg" viewBox="0 0 ${w} 44" width="100%" height="44" role="img"
      aria-label="Talk balance: therapist ${therapistPct} percent, client ${clientPct} percent">
    <rect x="0" y="8" width="${tW}" height="20" rx="4" fill="${THERAPIST}" />
    <rect x="${tW}" y="8" width="${cW}" height="20" rx="4" fill="${CLIENT}" />
    ${tW > 46 ? `<text x="8" y="22" font-size="11" font-weight="700" fill="#ffffff">${therapistPct}%</text>` : ''}
    ${cW > 46 ? `<text x="${tW + 8}" y="22" font-size="11" font-weight="700" fill="#ffffff">${clientPct}%</text>` : ''}
    <text x="0" y="41" font-size="10" fill="${MUTED}">Therapist</text>
    <text x="${w}" y="41" font-size="10" fill="${MUTED}" text-anchor="end">Client</text>
  </svg>`
}

/** Grouped column chart: words spoken per minute of session time. */
function timelineChart(stats: ReportStats): string {
  const buckets = stats.timeline
  if (buckets.length === 0) return ''
  const w = 460
  const h = 130
  const padB = 18
  const max = Math.max(1, ...buckets.map((b) => Math.max(b.therapistWords, b.clientWords)))
  const slot = w / buckets.length
  const barW = Math.max(2, Math.min(9, slot / 2 - 1))

  const bars = buckets
    .map((b, i) => {
      const x = i * slot + slot / 2
      const tH = Math.round(((h - padB) * b.therapistWords) / max)
      const cH = Math.round(((h - padB) * b.clientWords) / max)
      return (
        `<rect x="${(x - barW - 0.5).toFixed(1)}" y="${h - padB - tH}" width="${barW}" height="${tH}" fill="${THERAPIST}" rx="1.5" />` +
        `<rect x="${(x + 0.5).toFixed(1)}" y="${h - padB - cH}" width="${barW}" height="${cH}" fill="${CLIENT}" rx="1.5" />`
      )
    })
    .join('')

  // Label roughly every fifth column so the axis stays readable.
  const step = Math.max(1, Math.ceil(buckets.length / 6))
  const labels = buckets
    .map((b, i) =>
      i % step === 0
        ? `<text x="${(i * slot + slot / 2).toFixed(1)}" y="${h - 4}" font-size="9" fill="${MUTED}" text-anchor="middle">${b.minute}m</text>`
        : ''
    )
    .join('')

  return `<svg class="sr-svg" viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img"
      aria-label="Words spoken per minute by therapist and client">
    <line x1="0" y1="${h - padB}" x2="${w}" y2="${h - padB}" stroke="${RULE}" stroke-width="1" />
    ${bars}${labels}
  </svg>`
}

/** Horizontal bars for module activity counts. */
function activityChart(stats: ReportStats): string {
  if (stats.activities.length === 0) return ''
  const rows = stats.activities.slice(0, 6)
  const max = Math.max(...rows.map((r) => r.count))
  return `<div class="sr-actlist">${rows
    .map((r) => {
      const pct = Math.round((r.count / max) * 100)
      return `<div class="sr-actrow">
        <div class="sr-actname">${esc(r.name)}</div>
        <div class="sr-acttrack"><div class="sr-actfill" style="width:${pct}%"></div></div>
        <div class="sr-actcount">${r.count}</div>
      </div>`
    })
    .join('')}</div>`
}

const DASH = '—'

function fmtNum(v: number | null | undefined, suffix = ''): string {
  return v == null ? DASH : `${v}${suffix}`
}

function fmtDate(iso: string | null): string {
  if (!iso) return DASH
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? DASH : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

/** MOOD_SCORE -> Mood score */
function prettyMetric(type: string): string {
  const t = type.replace(/[_-]+/g, ' ').trim().toLowerCase()
  return t.charAt(0).toUpperCase() + t.slice(1)
}

function startedLabel(late: number | null | undefined): string | null {
  if (late == null) return null
  if (Math.abs(late) <= 2) return 'Started on time'
  return late > 0 ? `Started ${late} min late` : `Started ${-late} min early`
}

/** Grid of labelled figures. */
function facts(rows: [string, string][]): string {
  return `<div class="sr-facts">${rows
    .map(([k, v]) => `<div class="sr-fact"><span>${esc(k)}</span><b>${esc(v)}</b></div>`)
    .join('')}</div>`
}

function conversationSection(stats: ReportStats): string {
  const c = stats.conversation
  if (!c) return ''
  const rows: [string, string][] = [
    ['Therapist turns', `${c.therapistTurns}`],
    ['Client turns', `${c.clientTurns}`],
    ['Average client turn', fmtNum(c.avgClientWordsPerTurn, ' words')],
    ['Longest client turn', fmtNum(c.longestClientTurnWords, ' words')],
    ['Minutes with no speech', `${c.silentMinutes}`],
  ]
  const unattributed = c.unattributedLines > 0
    ? ` <span class="sr-warn">${c.unattributedLines} transcript line${c.unattributedLines === 1 ? ' was' : 's were'} not attributed to either speaker and left out.</span>`
    : ''
  return `<h3 class="sr-sh">Conversation</h3>
    ${facts(rows)}
    <p class="sr-note">A turn is everything one person says before the other speaks.${unattributed}</p>`
}

function accuracyCell(m: ModuleStat): string {
  if (m.accuracyPct == null) return DASH
  return m.answers ? `${m.accuracyPct}% (${m.answers.correct}/${m.answers.total})` : `${m.accuracyPct}%`
}

function table(head: string[], rows: string[][], cls = ''): string {
  return `<table class="sr-table ${cls}"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
}

function modulesSection(stats: ReportStats): string {
  const mods = stats.modules ?? []
  if (mods.length === 0) return ''
  const hasTime = mods.some((m) => m.minutes != null)
  const hasScores = mods.some((m) => m.accuracyPct != null || m.bestScore != null || m.errors != null)
  const head = ['Module', ...(hasTime ? ['Time'] : []), 'Events', 'Finished',
    ...(hasScores ? ['Accuracy', 'Best score', 'Errors'] : [])]
  const rows = mods.map((m) => [
    m.name,
    ...(hasTime ? [m.minutes == null ? DASH : `${m.minutes} min`] : []),
    `${m.events}`,
    `${m.completions}`,
    ...(hasScores ? [accuracyCell(m), fmtNum(m.bestScore), fmtNum(m.errors)] : []),
  ])
  return `<h3 class="sr-sh">Module results</h3>
    ${table(head, rows)}
    <p class="sr-note">Measured by the activities themselves. ${DASH} means the activity doesn't record that figure.</p>`
}

const WHEN_LABEL: Record<string, string> = { before: 'before', after: 'after', check_in: 'check-in' }

function moodsSection(stats: ReportStats): string {
  const moods = stats.moods ?? []
  if (moods.length === 0) return ''
  const chips = moods.map((m) => {
    const where = `${m.minute != null ? `min ${m.minute} · ` : ''}${m.name} (${WHEN_LABEL[m.when] ?? m.when})`
    return `<div class="sr-mood"><b>${esc(m.mood)}</b><span>${esc(where)}</span></div>`
  })
  return `<h3 class="sr-sh">Feelings the client reported</h3>
    <div class="sr-moods">${chips.join('<div class="sr-mood-arrow">→</div>')}</div>`
}

function measuresSection(stats: ReportStats): string {
  const measures = stats.measures ?? []
  if (measures.length === 0) return ''
  return `<h3 class="sr-sh">Measures recorded this session</h3>
    ${facts(measures.map((m): [string, string] => [prettyMetric(m.metricType), measureValue(m.value, m.unit)]))}`
}

/** 6 + "scale_1_10" -> "6 / 10"; 40 + "%" -> "40%". */
function measureValue(value: number, unit: string | null): string {
  if (!unit) return `${value}`
  const scale = /^scale_\d+_(\d+)$/i.exec(unit)
  if (scale) return `${value} / ${scale[1]}`
  if (unit === '%') return `${value}%`
  return `${value} ${unit.replace(/_/g, ' ')}`
}

function historySection(stats: ReportStats): string {
  const history = stats.history ?? []
  if (history.length === 0) return ''
  const mods = (stats.modules ?? []).filter((m) => m.accuracyPct != null)
  const current = {
    minutes: stats.timing?.actualMinutes ?? stats.durationMinutes,
    clientSharePct: stats.talk.clientSharePct,
    activityEvents: stats.activityTotal,
    moduleAccuracy: Object.fromEntries(mods.map((m) => [m.module, m.accuracyPct as number])) as Record<string, number>,
  }
  const cols = [...history, current]
  const rows: string[][] = [
    ['Session length', ...cols.map((c) => fmtNum(c.minutes, ' min'))],
    ['Client share of talk', ...cols.map((c) => fmtNum(c.clientSharePct, '%'))],
    ['Activity events', ...cols.map((c) => `${c.activityEvents}`)],
    // Accuracy for this session's scored modules, where earlier sessions had them.
    ...mods.map((m) => [`${m.name} accuracy`, ...cols.map((c) => fmtNum(c.moduleAccuracy[m.module], '%'))]),
  ]
  const head = ['', ...history.map((h) => fmtDate(h.date)), 'This session']
  return `<h3 class="sr-sh">Compared with earlier sessions</h3>
    ${table(head, rows, 'sr-hist')}
    <p class="sr-note">The client's earlier sessions with you that have a report, oldest first.</p>`
}

/**
 * Build the statistics section. Returns '' when there is nothing measured at
 * all, so the report simply omits the section rather than showing empty charts.
 */
export function reportStatsToHtml(stats: ReportStats | null | undefined): string {
  if (!stats) return ''
  const { talk, activities, activityTotal, durationMinutes, noteCount } = stats
  const hasAnything = talk.captured || activityTotal > 0 || noteCount > 0
    || stats.timing?.actualMinutes != null || (stats.modules?.length ?? 0) > 0
  if (!hasAnything) return ''

  const clientPct = talk.clientSharePct
  const therapistPct = clientPct == null ? null : 100 - clientPct
  // Transcript speakers are assigned by audio track, not diarised: the local mic
  // is the therapist and each remote participant is a client. Zero client words
  // alongside therapist speech therefore means no client audio was ever piped —
  // a solo session. Drawing that as a 100/0 bar reads like a broken chart, so we
  // say what actually happened instead.
  const soloSession = talk.captured && talk.clientWords === 0 && talk.therapistWords > 0

  const timing = stats.timing
  const tiles = [
    timing?.actualMinutes != null
      ? tile(`${timing.actualMinutes}`, 'Session minutes', startedLabel(timing.lateStartMinutes) ?? 'start to end of call')
      : '',
    durationMinutes != null ? tile(`${durationMinutes}`, 'Minutes of talk', 'first to last utterance') : '',
    talk.captured ? tile(`${talk.clientWords + talk.therapistWords}`, 'Words spoken', `${talk.totalLines} utterances`) : '',
    !soloSession && clientPct != null
      ? tile(`${clientPct}%`, 'Client share of talk', `${talk.clientWords} client words`)
      : '',
    tile(`${activityTotal}`, 'Activity events', `${activities.length} module${activities.length === 1 ? '' : 's'} used`),
    stats.callPlan ? tile(`${stats.callPlan.tasksDone}/${stats.callPlan.tasksTotal}`, 'Call plan tasks done') : '',
  ]
    .filter(Boolean)
    .join('')

  const talkSection = soloSession
    ? `<h3 class="sr-sh">Talk balance</h3>
       <p class="sr-note sr-warn">Solo session — no client audio was recorded, so talk balance cannot be reported. ${talk.therapistWords} words were captured from the therapist across ${talk.therapistLines} utterances.</p>`
    : clientPct != null && therapistPct != null
      ? `<h3 class="sr-sh">Talk balance</h3>
         ${talkBar(therapistPct, clientPct)}
         <p class="sr-note">Measured by words spoken. Therapist ${talk.therapistWords} words across ${talk.therapistLines} utterances; client ${talk.clientWords} words across ${talk.clientLines}.</p>`
      : ''

  const timelineSection = talk.captured
    ? `<h3 class="sr-sh">Participation over the session</h3>
       ${timelineChart(stats)}
       <p class="sr-note">${soloSession
         ? '<span class="sr-key sr-key-t"></span>Therapist — words per minute of session time.'
         : '<span class="sr-key sr-key-t"></span>Therapist <span class="sr-key sr-key-c"></span>Client — words per minute of session time.'}</p>`
    : ''

  const activitySection =
    activities.length > 0
      ? `<h3 class="sr-sh">Activities used</h3>
         ${activityChart(stats)}
         <p class="sr-note">Logged in-session activity events per module.</p>`
      : ''

  // Stated plainly rather than drawn as an empty chart — transcripts are deleted
  // 24h after the session, and consent may have been declined.
  const noTranscript = !talk.captured
    ? `<p class="sr-note sr-warn">No transcript was captured for this session, so talk-balance and participation figures are unavailable. Activity counts above are unaffected.</p>`
    : ''

  return `<div class="sr-stats">
    <h2>Session at a Glance</h2>
    <div class="sr-tiles">${tiles}</div>
    ${talkSection}
    ${timelineSection}
    ${soloSession ? '' : conversationSection(stats)}
    ${stats.modules?.length ? modulesSection(stats) : activitySection}
    ${moodsSection(stats)}
    ${measuresSection(stats)}
    ${historySection(stats)}
    ${noTranscript}
  </div>`
}

/** CSS for the statistics block, appended to the shared report stylesheet. */
export const REPORT_STATS_CSS = `
  .staad-report .sr-stats { margin: 0 0 24px; }
  .staad-report .sr-stats h2 {
    font-size: 15px; font-weight: 700; color: ${INK}; margin: 0 0 12px;
    padding-left: 10px; border-left: 3px solid ${THERAPIST};
  }
  .staad-report .sr-sh { font-size: 12px; font-weight: 700; color: #3c4d47; margin: 16px 0 6px; }
  .staad-report .sr-tiles { display: flex; flex-wrap: wrap; gap: 8px; }
  .staad-report .sr-tile {
    flex: 1 1 110px; min-width: 110px; padding: 10px 12px;
    border: 1px solid ${RULE}; border-radius: 10px; background: #f7faf9;
  }
  .staad-report .sr-tile-v { font-size: 20px; font-weight: 700; color: ${THERAPIST}; line-height: 1.1; }
  .staad-report .sr-tile-l { font-size: 11px; font-weight: 600; color: ${INK}; margin-top: 3px; }
  .staad-report .sr-tile-s { font-size: 10px; color: ${MUTED}; margin-top: 1px; }
  .staad-report .sr-svg { display: block; max-width: 100%; }
  .staad-report .sr-note { font-size: 10px; color: ${MUTED}; margin: 4px 0 0; line-height: 1.5; }
  .staad-report .sr-warn { color: #a8632a; }
  .staad-report .sr-key {
    display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin: 0 4px 0 0;
  }
  .staad-report .sr-key-t { background: ${THERAPIST}; }
  .staad-report .sr-key-c { background: ${CLIENT}; margin-left: 10px; }
  .staad-report .sr-actlist { display: flex; flex-direction: column; gap: 5px; }
  .staad-report .sr-actrow { display: flex; align-items: center; gap: 8px; }
  .staad-report .sr-actname { flex: 0 0 132px; font-size: 11px; color: ${INK}; }
  .staad-report .sr-acttrack { flex: 1; height: 12px; background: #eef3f1; border-radius: 3px; overflow: hidden; }
  .staad-report .sr-actfill { height: 100%; background: ${THERAPIST}; border-radius: 3px; }
  .staad-report .sr-actcount { flex: 0 0 24px; font-size: 11px; font-weight: 700; color: ${MUTED}; text-align: right; }
  .staad-report .sr-facts { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 2px 16px; }
  .staad-report .sr-fact {
    display: flex; justify-content: space-between; gap: 8px; font-size: 11px; color: ${INK};
    padding: 3px 0; border-bottom: 1px solid ${RULE};
  }
  .staad-report .sr-fact span { color: ${MUTED}; }
  .staad-report .sr-table { width: 100%; border-collapse: collapse; font-size: 11px; color: ${INK}; }
  .staad-report .sr-table th { text-align: left; font-weight: 600; color: ${MUTED}; padding: 4px 6px; border-bottom: 1px solid ${RULE}; }
  .staad-report .sr-table td { padding: 4px 6px; border-bottom: 1px solid ${RULE}; }
  .staad-report .sr-table th:not(:first-child), .staad-report .sr-table td:not(:first-child) { text-align: right; }
  .staad-report .sr-hist td:last-child { font-weight: 700; color: ${THERAPIST}; }
  .staad-report .sr-moods { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .staad-report .sr-mood {
    display: flex; flex-direction: column; padding: 5px 9px; border: 1px solid ${RULE};
    border-radius: 8px; background: #fdf8f2;
  }
  .staad-report .sr-mood b { font-size: 12px; color: ${CLIENT}; }
  .staad-report .sr-mood span { font-size: 10px; color: ${MUTED}; }
  .staad-report .sr-mood-arrow { color: ${MUTED}; font-size: 12px; }
  @media print { .staad-report .sr-stats { break-inside: avoid; } .staad-report .sr-table { break-inside: avoid; } }
`
