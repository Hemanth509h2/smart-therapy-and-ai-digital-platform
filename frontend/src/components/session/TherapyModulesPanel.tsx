'use client'
import { useEffect, useMemo, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import { Blocks, Clock, Eye, EyeOff, Play, Radio, Search, Sparkles, Target, X } from 'lucide-react'
import { MODULE_CATEGORIES, type ModuleItem } from '@/lib/modules'
import { MODULE_DETAILS } from '@/lib/moduleDetails'
import { RC } from './roomTheme'
import { useModuleSettings } from '@/hooks/useModuleSettings'

// Loaded only when the therapist asks for a preview.
const ModuleLivePreview = dynamic(() => import('./ModuleLivePreview'), { ssr: false })

// The in-session module picker, shown as an overlay above the call. Browse by
// category (or search), pick a module to see what it is for, then start it.
// It uses the same permission filter and launch callback as before.

type Row = { mod: ModuleItem; catId: string; catName: string; catEmoji: string; iconBg: string; iconBorder: string; accent: string }

// The therapist's last-started modules, kept in this browser only.
const RECENT_KEY = 'staad-recent-modules'
const RECENT_MAX = 6

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]')
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
  } catch {
    return []
  }
}

function rememberRecent(id: string) {
  try {
    const next = [id, ...readRecent().filter((x) => x !== id)].slice(0, RECENT_MAX)
    localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {}
}

export default function TherapyModulesPanel({
  allowedModuleIds,
  activeModuleId = null,
  onLaunch,
  onClose,
}: {
  allowedModuleIds?: string[] | null
  /** The module currently running in the session; its tile is marked LIVE. */
  activeModuleId?: string | null
  onLaunch: (moduleId: string, moduleName: string) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<string>('all')
  const [recent] = useState<string[]>(() => (typeof window === 'undefined' ? [] : readRecent()))
  // The module picked in the grid; shown in the detail pane until started.
  const [pickedId, setPickedId] = useState<string | null>(activeModuleId)
  const [starting, setStarting] = useState(false)
  // The module under the pointer: previewed in the detail pane while nothing
  // has been picked yet.
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const tileRefs = useRef(new Map<string, HTMLButtonElement>())

  const allowSet = allowedModuleIds == null ? null : new Set(allowedModuleIds)
  // Modules an admin switched off globally are hidden; featured ones are badged.
  const { disabled, featured } = useModuleSettings()

  const categories = useMemo(
    () =>
      MODULE_CATEGORIES.map((c) => ({
        ...c,
        modules: c.modules.filter((m) => (!allowSet || allowSet.has(m.id)) && !disabled.has(m.id)),
      })).filter((c) => c.modules.length > 0),
    // allowedModuleIds is a stable-enough array from the profile; keying on its
    // joined form avoids re-filtering on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allowedModuleIds?.join(','), disabled]
  )

  const allRows = useMemo(() => {
    const out: Row[] = []
    for (const c of categories) {
      for (const m of c.modules) {
        out.push({ mod: m, catId: c.id, catName: c.name, catEmoji: c.emoji, iconBg: c.iconBg, iconBorder: c.iconBorder, accent: c.accent })
      }
    }
    return out
  }, [categories])

  const recentRows = useMemo(
    () => recent.map((id) => allRows.find((r) => r.mod.id === id)).filter((r): r is Row => !!r),
    [recent, allRows]
  )
  const featuredRows = useMemo(() => allRows.filter((r) => featured.has(r.mod.id)), [allRows, featured])

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    // A search looks through everything, whichever tab is open.
    if (q) {
      return allRows.filter((r) =>
        `${r.mod.name} ${r.mod.desc} ${r.catName} ${MODULE_DETAILS[r.mod.id]?.focus ?? ''}`.toLowerCase().includes(q)
      )
    }
    if (tab === 'recent') return recentRows
    if (tab === 'featured') return featuredRows
    if (tab === 'all') return allRows
    return allRows.filter((r) => r.catId === tab)
  }, [allRows, recentRows, featuredRows, query, tab])

  const picked = allRows.find((r) => r.mod.id === pickedId) ?? null
  const hovered = picked ? null : allRows.find((r) => r.mod.id === hoveredId) ?? null

  const start = (row: Row | null) => {
    if (!row || starting) return
    // Already running: starting it again changes nothing, so just go back.
    if (row.mod.id === activeModuleId) {
      onClose()
      return
    }
    setStarting(true)
    rememberRecent(row.mod.id)
    onLaunch(row.mod.id, row.mod.name)
  }

  // Escape closes; the arrow keys move through the modules; Enter starts the
  // picked one.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
        return
      }
      const inSearch = (e.target as HTMLElement | null)?.tagName === 'INPUT'
      if (e.key === 'Enter' && picked && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault()
        start(picked)
        return
      }
      if (!rows.length) return
      const i = rows.findIndex((r) => r.mod.id === pickedId)
      let next = -1
      if ((e.key === 'ArrowRight' && !inSearch) || (e.key === 'ArrowDown' && inSearch)) next =i < 0 ? 0 : Math.min(rows.length - 1, i + 1)
      else if (e.key === 'ArrowLeft' && !inSearch) next = i < 0 ? 0 : Math.max(0, i - 1)
      if (next >= 0) {
        e.preventDefault()
        const id = rows[next].mod.id
        setPickedId(id)
        tileRefs.current.get(id)?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, pickedId, picked, onClose])

  const tabs = [
    { id: 'all', label: 'All', emoji: '✨', count: allRows.length },
    ...(recentRows.length ? [{ id: 'recent', label: 'Recent', emoji: '🕘', count: recentRows.length }] : []),
    ...(featuredRows.length ? [{ id: 'featured', label: 'Featured', emoji: '⭐', count: featuredRows.length }] : []),
    ...categories.map((c) => ({ id: c.id, label: c.name, emoji: c.emoji, count: c.modules.length })),
  ]

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Therapy modules"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 90,
        display: 'flex',
        alignItems: 'flex-end',
        justifyContent: 'center',
        padding: '24px 24px 104px',
        background: 'rgba(27,43,38,0.10)',
        backdropFilter: 'blur(2px)',
      }}
    >
      <style>{`
        @keyframes tmp-in { from { opacity: 0; transform: translateY(12px) scale(0.985) } to { opacity: 1; transform: none } }
        @keyframes tmp-pop { from { opacity: 0; transform: translateY(6px) } to { opacity: 1; transform: none } }
        @keyframes tmp-wiggle { 0%,100% { transform: scale(1.14) rotate(-5deg) } 50% { transform: scale(1.14) rotate(5deg) } }
        .tmp-tile { transition: transform .18s cubic-bezier(.2,.8,.3,1.3), box-shadow .18s, border-color .18s, background .18s; }
        .tmp-tile:hover {
          transform: translateY(-5px) scale(1.03);
          border-color: ${RC.green} !important;
          background: linear-gradient(180deg, #ffffff 0%, #f1faf5 100%) !important;
          box-shadow: 0 12px 26px rgba(63,174,106,0.22), 0 0 0 3px rgba(63,174,106,0.10) !important;
        }
        .tmp-tile:active { transform: translateY(-2px) scale(0.99); }
        .tmp-emoji { transition: transform .2s, box-shadow .2s; }
        .tmp-tile:hover .tmp-emoji { animation: tmp-wiggle .6s ease-in-out; transform: scale(1.14); box-shadow: 0 6px 14px rgba(20,40,30,0.15); }
        .tmp-name { transition: color .18s; }
        .tmp-tile:hover .tmp-name { color: ${RC.greenDark}; }
        .tmp-peek {
          position: absolute; left: 50%; bottom: -1px; transform: translate(-50%, 6px);
          padding: 2px 9px; border-radius: 8px 8px 0 0; font-size: 10px; font-weight: 700;
          color: #fff; background: ${RC.green}; opacity: 0; transition: opacity .18s, transform .18s; white-space: nowrap;
        }
        .tmp-tile:hover .tmp-peek { opacity: 1; transform: translate(-50%, 0); }
        .tmp-tab { transition: background .15s, border-color .15s, transform .15s; }
        .tmp-tab:hover { transform: translateY(-1px); border-color: ${RC.green} !important; }
        .tmp-tile:focus-visible, .tmp-tab:focus-visible, .tmp-start:focus-visible { outline: 3px solid rgba(63,174,106,0.45); outline-offset: 2px; }
        .tmp-tab:hover { background: ${RC.tile}; }
        .tmp-start { transition: transform .15s, box-shadow .15s, filter .15s; }
        .tmp-preview-btn { transition: border-color .15s, background .15s; }
        .tmp-preview-btn:hover { border-color: ${RC.green} !important; background: ${RC.tileActive} !important; }
        .tmp-preview-btn:focus-visible { outline: 3px solid rgba(63,174,106,0.45); outline-offset: 2px; }
        .tmp-start:not(:disabled):hover { transform: translateY(-2px); box-shadow: 0 10px 22px rgba(63,174,106,0.4) !important; }
        .tmp-start:not(:disabled):hover { filter: brightness(0.94); }
        .tmp-body { display: grid; grid-template-columns: minmax(0, 1fr) 300px; min-height: 0; }
        @media (max-width: 760px) {
          .tmp-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) auto; }
          .tmp-detail { border-left: 0 !important; border-top: 1px solid ${RC.border}; max-height: 45%; }
          .tmp-hint { display: none; }
        }
        @media (prefers-reduced-motion: reduce) { .tmp-tile, .tmp-emoji, .tmp-anim, .tmp-tab, .tmp-start, .tmp-peek { animation: none !important; transition: none !important; } .tmp-tile:hover, .tmp-tab:hover, .tmp-start:hover { transform: none !important; } }
      `}</style>
      <section
        className="tmp-anim"
        style={{
          width: 'min(100%, 1080px)',
          height: 'min(62vh, 560px)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          borderRadius: 22,
          border: `1px solid ${RC.border}`,
          background: 'rgba(255,255,255,0.98)',
          boxShadow: '0 20px 52px rgba(25,50,42,0.22)',
          animation: 'tmp-in .22s ease-out',
        }}
      >
        <header style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 9, padding: '14px 18px 10px' }}>
          <Blocks size={20} color={RC.green} />
          <h2 style={{ margin: 0, color: RC.greenDark, fontSize: 16, fontWeight: 700, whiteSpace: 'nowrap' }}>Choose a module</h2>
          <span className="tmp-hint" style={{ color: RC.inkMuted, fontSize: 12 }}>Pick one to see what it does, then start it.</span>
          <div style={{ flex: 1 }} />
          <label style={{ width: 220, maxWidth: '34vw', height: 32, display: 'flex', alignItems: 'center', gap: 6, padding: '0 9px', borderRadius: 9, border: `1px solid ${RC.border}`, background: RC.tile }}>
            <Search size={14} color={RC.inkMuted} />
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search by name or skill"
              aria-label="Search modules"
              style={{ minWidth: 0, flex: 1, border: 0, outline: 0, background: 'transparent', color: RC.ink, fontSize: 12 }}
            />
            {query && (
              <button onClick={() => setQuery('')} aria-label="Clear search" style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer', display: 'grid', placeItems: 'center', color: RC.inkMuted }}>
                <X size={13} />
              </button>
            )}
          </label>
          <button onClick={onClose} aria-label="Close modules" style={{ width: 30, height: 30, border: 0, borderRadius: 8, background: 'transparent', color: RC.inkMuted, cursor: 'pointer', display: 'grid', placeItems: 'center' }}>
            <X size={19} />
          </button>
        </header>

        {/* Category tabs */}
        <nav aria-label="Module categories" style={{ flexShrink: 0, display: 'flex', gap: 6, padding: '0 18px 10px', overflowX: 'auto', borderBottom: `1px solid ${RC.border}` }}>
          {tabs.map((t) => {
            const active = !query && tab === t.id
            return (
              <button
                key={t.id}
                className="tmp-tab"
                onClick={() => {
                  setQuery('')
                  setTab(t.id)
                }}
                aria-pressed={active}
                style={{
                  flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 6,
                  padding: '6px 11px', borderRadius: 999, cursor: 'pointer', whiteSpace: 'nowrap',
                  border: `1.5px solid ${active ? RC.green : RC.border}`,
                  background: active ? RC.tileActive : '#fff',
                  color: active ? RC.greenDark : RC.ink, fontSize: 12, fontWeight: active ? 700 : 600,
                }}
              >
                <span aria-hidden>{t.emoji}</span>
                {t.label}
                <span style={{ fontSize: 10.5, fontWeight: 700, color: active ? RC.greenDark : RC.inkMuted, background: active ? '#fff' : RC.tile, borderRadius: 999, padding: '0 6px' }}>{t.count}</span>
              </button>
            )
          })}
        </nav>

        <div className="tmp-body" style={{ flex: 1 }}>
          {/* Module grid */}
          <div style={{ minHeight: 0, overflowY: 'auto', padding: 16 }}>
            {query && (
              <p style={{ margin: '0 0 10px', color: RC.inkMuted, fontSize: 12 }}>
                {rows.length} {rows.length === 1 ? 'module matches' : 'modules match'} “{query}”
              </p>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(118px, 1fr))', gap: 12 }}>
              {rows.map((row, i) => {
                const { mod, iconBg, iconBorder } = row
                const isPicked = mod.id === pickedId
                const running = mod.id === activeModuleId
                const focus = MODULE_DETAILS[mod.id]?.focus
                return (
                  <button
                    key={`${tab}-${mod.id}`}
                    ref={(el) => {
                      if (el) tileRefs.current.set(mod.id, el)
                      else tileRefs.current.delete(mod.id)
                    }}
                    className="tmp-tile"
                    onClick={() => setPickedId(mod.id)}
                    onDoubleClick={() => start(row)}
                    onMouseEnter={() => setHoveredId(mod.id)}
                    onMouseLeave={() => setHoveredId((h) => (h === mod.id ? null : h))}
                    title={`${mod.name}: click for details, double-click to start`}
                    aria-pressed={isPicked}
                    style={{
                      position: 'relative', minHeight: 124, padding: '16px 8px 10px', borderRadius: 15,
                      border: isPicked ? `2px solid ${RC.green}` : `1px solid ${RC.border}`,
                      background: isPicked ? RC.tileActive : '#fff', color: isPicked ? RC.greenDark : RC.ink,
                      cursor: 'pointer', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 7,
                      boxShadow: isPicked ? '0 0 0 3px rgba(63,174,106,0.18), 0 3px 10px rgba(20,40,30,0.08)' : '0 3px 10px rgba(20,40,30,0.04)',
                      animation: 'tmp-pop .25s ease-out both', animationDelay: `${Math.min(i, 16) * 18}ms`,
                    }}
                  >
                    {running && (
                      <span style={{ position: 'absolute', top: 7, left: 7, display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 9.5, fontWeight: 800, color: '#fff', background: RC.green, borderRadius: 999, padding: '1px 7px' }}>
                        <span style={{ width: 5, height: 5, borderRadius: '50%', background: '#fff' }} /> LIVE
                      </span>
                    )}
                    {featured.has(mod.id) && (
                      <Sparkles size={13} color="#E8B23C" style={{ position: 'absolute', top: 8, right: 8 }} aria-label="Featured" />
                    )}
                    <span className="tmp-emoji" aria-hidden="true" style={{ width: 46, height: 46, borderRadius: 13, display: 'grid', placeItems: 'center', fontSize: 25, background: iconBg, border: `1px solid ${iconBorder}` }}>{mod.emoji}</span>
                    <span className="tmp-name" style={{ fontSize: 12, lineHeight: 1.25, fontWeight: 700, textAlign: 'center' }}>{mod.name}</span>
                    {focus && <span style={{ fontSize: 10.5, color: RC.inkMuted, textAlign: 'center' }}>{focus}</span>}
                    {!isPicked && <span className="tmp-peek" aria-hidden>Click to view</span>}
                  </button>
                )
              })}
            </div>
            {rows.length === 0 && (
              <p style={{ margin: '8px 0', color: RC.inkMuted, fontSize: 13 }}>
                {query ? `No modules match “${query}”.` : 'No modules here.'}
              </p>
            )}
          </div>

          {/* Detail pane for the picked module */}
          <aside className="tmp-detail" aria-live="polite" style={{ minHeight: 0, overflowY: 'auto', borderLeft: `1px solid ${RC.border}`, background: '#fbfcfd', padding: 18, display: 'flex', flexDirection: 'column' }}>
            {hovered ? (
              <PickedModule
                key={`hover-${hovered.mod.id}`}
                row={hovered}
                running={hovered.mod.id === activeModuleId}
                featured={featured.has(hovered.mod.id)}
                starting={false}
                preview
                onStart={() => {}}
              />
            ) : picked ? (
              <PickedModule
                key={picked.mod.id}
                row={picked}
                running={picked.mod.id === activeModuleId}
                featured={featured.has(picked.mod.id)}
                starting={starting}
                onStart={() => start(picked)}
              />
            ) : (
              <div style={{ margin: 'auto', textAlign: 'center', color: RC.inkMuted, fontSize: 13, lineHeight: 1.5 }}>
                <div style={{ fontSize: 34, marginBottom: 8 }} aria-hidden>👈</div>
                Pick a module to see what it’s for and how long it takes.
                <div style={{ marginTop: 10, fontSize: 11.5 }}>Tip: double-click a module to start it straight away.</div>
              </div>
            )}
          </aside>
        </div>
      </section>
    </div>
  )
}

function PickedModule({ row, running, featured, starting, preview = false, onStart }: { row: Row; running: boolean; featured: boolean; starting: boolean; preview?: boolean; onStart: () => void }) {
  const { mod } = row
  const details = MODULE_DETAILS[mod.id]
  // Live preview of the module (private room, never shown to the client).
  const [showPreview, setShowPreview] = useState(false)
  const chip = (key: string, icon: React.ReactNode, text: string) => (
    <span key={key} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, fontWeight: 600, color: RC.ink, background: '#fff', border: `1px solid ${RC.border}`, borderRadius: 999, padding: '3px 9px' }}>
      {icon}
      {text}
    </span>
  )
  return (
    <div className="tmp-anim" style={{ display: 'flex', flexDirection: 'column', gap: 12, animation: 'tmp-pop .2s ease-out', flex: 1 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <span aria-hidden style={{ width: 62, height: 62, flexShrink: 0, borderRadius: 16, display: 'grid', placeItems: 'center', fontSize: 34, background: row.iconBg, border: `1px solid ${row.iconBorder}` }}>{mod.emoji}</span>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: row.accent, textTransform: 'uppercase', letterSpacing: 0.4 }}>
            {row.catName}
          </div>
          <h3 style={{ margin: '2px 0 0', fontSize: 18, lineHeight: 1.2, color: RC.ink }}>{mod.name}</h3>
        </div>
      </div>

      <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.5, color: RC.ink }}>{details?.blurb ?? mod.desc}</p>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {details?.focus && chip('focus', <Target size={12} color={RC.green} />, details.focus)}
        {details?.minutes && chip('minutes', <Clock size={12} color={RC.green} />, `${details.minutes} min`)}
        {details?.approaches?.map((a) => chip(a, null, a))}
        {featured && chip('featured', <Sparkles size={12} color="#E8B23C" />, 'Featured')}
      </div>
      {details?.blurb && mod.desc && <p style={{ margin: 0, fontSize: 12, color: RC.inkMuted }}>{mod.desc}</p>}

      {!preview && (
        <>
          <button
            type="button"
            className="tmp-preview-btn"
            onClick={() => setShowPreview((v) => !v)}
            aria-expanded={showPreview}
            style={{
              alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 12px',
              borderRadius: 999, border: `1px solid ${RC.border}`, background: '#fff', color: RC.ink,
              fontSize: 12.5, fontWeight: 700, cursor: 'pointer',
            }}
          >
            {showPreview ? <EyeOff size={14} /> : <Eye size={14} />}
            {showPreview ? 'Hide preview' : 'Preview module'}
          </button>
          {showPreview && (
            <div>
              <ModuleLivePreview moduleId={mod.id} />
              <span style={{ display: 'block', marginTop: 4, fontSize: 11, color: RC.inkMuted }}>
                Only you see this preview. Try it here; your client sees the module once you start it.
              </span>
            </div>
          )}
        </>
      )}

      <div style={{ flex: 1 }} />
      {running && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, color: RC.greenDark }}>
          <Radio size={13} /> Running in this session now
        </div>
      )}
      {preview ? (
        <div style={{ padding: '11px 14px', borderRadius: 13, border: `1.5px dashed ${RC.green}`, color: RC.greenDark, fontSize: 13, fontWeight: 700, textAlign: 'center' }}>
          Click the module to choose it
        </div>
      ) : (
      <button
        className="tmp-start"
        onClick={onStart}
        disabled={starting}
        style={{
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8,
          padding: '12px 16px', borderRadius: 13, border: 0, cursor: starting ? 'default' : 'pointer',
          background: RC.green, color: '#fff', fontSize: 14.5, fontWeight: 700,
          boxShadow: '0 6px 16px rgba(63,174,106,0.32)', opacity: starting ? 0.7 : 1,
        }}
      >
        <Play size={16} fill="#fff" />
        {starting ? 'Starting…' : running ? 'Back to session' : `Start ${mod.name}`}
      </button>
      )}
      {!running && !preview && <span style={{ fontSize: 11, color: RC.inkMuted, textAlign: 'center' }}>Your client sees it as soon as it starts.</span>}
    </div>
  )
}
