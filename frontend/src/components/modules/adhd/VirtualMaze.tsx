'use client'

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { doc, onSnapshot, updateDoc } from 'firebase/firestore'
import { Leaf, Waves, Moon, Timer, Box, Ban, Footprints, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Lock, RotateCcw, Square, Route } from 'lucide-react';
import { db } from '@/lib/firestore'
import { logModuleEvent } from '@/lib/sessionEvents'
import { staadPraise, staadSpeak, type VoiceLanguage } from '@/lib/voice/staadVoice'
import { useVoiceLanguage } from '@/lib/voice/useVoiceLanguage'

interface VirtualMazeProps {
  sessionId: string
  role: 'therapist' | 'client'
  isLocked: boolean
}

type Difficulty = 'easy' | 'medium' | 'hard'
type ThemeName = 'calm' | 'ocean' | 'night'
type Direction = 'up' | 'down' | 'left' | 'right'

interface Pos {
  row: number
  col: number
}

/* Spoken when the exit is reached by a longer route. Written per language so a
   Hindi/Telugu session is not handed an English sentence to read through Hindi
   or Telugu pronunciation rules. */
function extraMovesLine(lang: VoiceLanguage, extra: number): string {
  if (lang === 'hi-IN') {
    return `तुमने रास्ता ढूँढ लिया, ${extra} ज़्यादा ${extra === 1 ? 'चाल' : 'चालों'} के साथ। क्या तुम सबसे छोटा रास्ता ढूँढ सकते हो?`
  }
  if (lang === 'te-IN') {
    return `నువ్వు దారి కనుగొన్నావు, ${extra} అదనపు ${extra === 1 ? 'అడుగుతో' : 'అడుగులతో'}. అతి చిన్న దారి కనుగొనగలవా?`
  }
  return `You found the way out, with ${extra} extra move${extra === 1 ? '' : 's'}. Can you find the shortest path?`
}

const DIFFICULTY_MAP: Record<Difficulty, number> = {
  easy: 7,
  medium: 11,
  hard: 15,
}

/* Segmented control copy: bold name stacked over the muted grid size. */
const DIFFICULTY_LABELS: { key: Difficulty; label: string; size: string }[] = [
  { key: 'easy', label: 'Easy', size: '7 × 7' },
  { key: 'medium', label: 'Medium', size: '11 × 11' },
  { key: 'hard', label: 'Hard', size: '15 × 15' },
]

const THEME_LIST: { key: ThemeName; label: string; Icon: typeof Leaf; tint: string }[] = [
  { key: 'calm', label: 'Calm', Icon: Leaf, tint: '#3fae6a' },
  { key: 'ocean', label: 'Ocean', Icon: Waves, tint: '#2563EB' },
  { key: 'night', label: 'Night', Icon: Moon, tint: '#6d5bd0' },
]

/* ---- Design tokens for the light module canvas (#ffffff) ----
   Dark ink on light surfaces everywhere; white only ever sits on a solid
   saturated fill (navy walls, coral start marker, the green player sprite). */
const UI = {
  card: '#ffffff',
  border: '#e7eaef',
  shadow: '0 6px 18px rgba(20,30,40,0.05)',
  shadowKey: '0 6px 16px rgba(20,30,40,0.10)',
  ink: '#1e2a3a',
  inkSoft: '#4b5563',
  muted: '#8b9096',
  blue: '#2563EB',
  blueSoft: 'rgba(37,99,235,0.07)',
  coral: '#ff5a5f',
  coralInk: '#e0393f',
  coralSoft: 'rgba(255,90,95,0.10)',
  green: '#3fae6a',
  greenInk: '#2f7d4f',
  greenSoft: 'rgba(63,174,106,0.12)',
} as const

/* Theme now only re-tints the maze surfaces — the trail, start marker and goal
   keep the reference palette (coral / green) so contrast never regresses. */
const THEME_COLORS: Record<ThemeName, {
  wall: string
  wallEdge: string
  board: string
  corridor: string
}> = {
  calm: { wall: '#1e2a3a', wallEdge: '#33415a', board: '#f4f7f5', corridor: '#ffffff' },
  ocean: { wall: '#16324c', wallEdge: '#2b5478', board: '#f1f6fb', corridor: '#ffffff' },
  night: { wall: '#1c1b30', wallEdge: '#37345c', board: '#f5f3fb', corridor: '#ffffff' },
}

const START: Pos = { row: 0, col: 0 }

const TIME_LIMITS = [60, 90, 120]

/* Fewest steps from start to goal (BFS over open cells). The maze is a
   perfect maze, so this is the length of its one true route; -1 if unreachable. */
function shortestPathLength(maze: number[], gridSize: number, start: Pos, goal: Pos): number {
  if (maze.length !== gridSize * gridSize || maze[start.row * gridSize + start.col] === 1) return -1
  const dist = new Array(maze.length).fill(-1)
  const queue: number[] = [start.row * gridSize + start.col]
  dist[queue[0]] = 0
  const goalIdx = goal.row * gridSize + goal.col
  for (let head = 0; head < queue.length; head++) {
    const idx = queue[head]
    if (idx === goalIdx) return dist[idx]
    const r = Math.floor(idx / gridSize)
    const c = idx % gridSize
    for (const [dr, dc] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      const nr = r + dr
      const nc = c + dc
      if (nr < 0 || nr >= gridSize || nc < 0 || nc >= gridSize) continue
      const n = nr * gridSize + nc
      if (maze[n] === 1 || dist[n] !== -1) continue
      dist[n] = dist[idx] + 1
      queue.push(n)
    }
  }
  return -1
}

function generateMaze(gridSize: number): { maze: number[]; startPos: Pos; goalPos: Pos } {
  const cells = gridSize * gridSize
  const maze = new Array(cells).fill(1)
  const visited = new Set<string>()

  const getIdx = (r: number, c: number) => r * gridSize + c
  const inBounds = (r: number, c: number) => r >= 0 && r < gridSize && c >= 0 && c < gridSize
  const isRoom = (r: number, c: number) => r % 2 === 0 && c % 2 === 0

  const stack: Pos[] = [{ row: 0, col: 0 }]
  maze[getIdx(0, 0)] = 0
  visited.add('0-0')

  while (stack.length > 0) {
    const current = stack[stack.length - 1]
    const neighbors: { dr: number; dc: number }[] = []

    for (const [dr, dc] of [[-2, 0], [2, 0], [0, -2], [0, 2]] as const) {
      const nr = current.row + dr
      const nc = current.col + dc
      const key = `${nr}-${nc}`
      if (inBounds(nr, nc) && isRoom(nr, nc) && !visited.has(key)) {
        neighbors.push({ dr, dc })
      }
    }

    if (neighbors.length > 0) {
      const { dr, dc } = neighbors[Math.floor(Math.random() * neighbors.length)]
      const nr = current.row + dr
      const nc = current.col + dc
      maze[getIdx(current.row + dr / 2, current.col + dc / 2)] = 0
      maze[getIdx(nr, nc)] = 0
      visited.add(`${nr}-${nc}`)
      stack.push({ row: nr, col: nc })
    } else {
      stack.pop()
    }
  }

  // Goal must sit on a carved room (even,even). Odd grid sizes already land
  // there; even sizes would otherwise put the flag inside a wall.
  const goalPos: Pos = {
    row: (gridSize - 1) % 2 === 0 ? gridSize - 1 : gridSize - 2,
    col: (gridSize - 1) % 2 === 0 ? gridSize - 1 : gridSize - 2,
  }
  maze[getIdx(START.row, START.col)] = 0
  maze[getIdx(goalPos.row, goalPos.col)] = 0

  if (shortestPathLength(maze, gridSize, START, goalPos) < 0) {
    let r = START.row
    let c = START.col
    while (c < goalPos.col) {
      maze[getIdx(r, c)] = 0
      c += 1
      maze[getIdx(r, c)] = 0
    }
    while (r < goalPos.row) {
      maze[getIdx(r, c)] = 0
      r += 1
      maze[getIdx(r, c)] = 0
    }
  }

  return { maze, startPos: { ...START }, goalPos }
}

/* Only the shortest path counts as a correct solve. Any step beyond it is an
   extra move — backtracking out of a dead end included. */
function getRating(extraMoves: number): { stars: string; text: string } {
  if (extraMoves === 0) return { stars: '⭐⭐⭐', text: 'Perfect — shortest path!' }
  if (extraMoves <= 6) return { stars: '⭐⭐', text: 'Solved, but not the shortest path' }
  return { stars: '⭐', text: 'Solved — try to find the shortest path' }
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export default function VirtualMaze({ sessionId, role, isLocked }: VirtualMazeProps) {
  const isTherapist = role === 'therapist'
  const canInteract = isTherapist || !isLocked

  const voiceLanguage = useVoiceLanguage(sessionId)
  const voiceLangRef = useRef(voiceLanguage)
  voiceLangRef.current = voiceLanguage

  const [difficulty, setDifficulty] = useState<Difficulty>('easy')
  const [themeName, setThemeName] = useState<ThemeName>('calm')
  const [gridSize, setGridSize] = useState(7)
  const [maze, setMaze] = useState<number[]>([])
  const [playerPos, setPlayerPos] = useState<Pos>({ row: 0, col: 0 })
  const [goalPos, setGoalPos] = useState<Pos>({ row: 0, col: 0 })
  const [visited, setVisited] = useState<string[]>([])
  const [wrongMoves, setWrongMoves] = useState(0)
  const [moveCount, setMoveCount] = useState(0)
  const [completed, setCompleted] = useState(false)
  const [completionTime, setCompletionTime] = useState(0)
  const [timerMode, setTimerMode] = useState(false)
  const [timeLimit, setTimeLimit] = useState(60)
  const [timeRemaining, setTimeRemaining] = useState(60)
  const [timeUp, setTimeUp] = useState(false)
  const [mazeReady, setMazeReady] = useState(false)
  const [bumpCell, setBumpCell] = useState('')
  const [elapsed, setElapsed] = useState(0)
  const [startTime, setStartTime] = useState<number | null>(null)

  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const elapsedRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const timeRemainingRef = useRef(timeRemaining)
  timeRemainingRef.current = timeRemaining

  const theme = THEME_COLORS[themeName]

  // Start is fixed at the top-left room for every generated maze.
  const shortestMoves = useMemo(
    () => (maze.length ? shortestPathLength(maze, gridSize, START, goalPos) : -1),
    [maze, gridSize, goalPos],
  )
  const extraMoves = shortestMoves > 0 ? Math.max(0, moveCount - shortestMoves) : 0

  const mazeReadyRef = useRef(false)
  const [snapshotLoaded, setSnapshotLoaded] = useState(false)
  const writeToFirestore = useCallback(async (data: Record<string, unknown>) => {
    try {
      await updateDoc(doc(db, 'liveSessions', sessionId), {
        ...data,
        'timestamps.updatedAt': new Date().toISOString(),
      })
    } catch (err) {
      console.error('Virtual maze sync failed', err)
    }
  }, [sessionId])

  useEffect(() => {
    const unsub = onSnapshot(doc(db, 'liveSessions', sessionId), (snap) => {
      setSnapshotLoaded(true)
      if (!snap.exists()) return
      const data = snap.data()
      const s = data.moduleState || {}

      if (Array.isArray(s.vmMaze) && s.vmMaze.length > 0) {
        setMaze(s.vmMaze)
        setMazeReady(true)
        mazeReadyRef.current = true
      }
      if (typeof s.vmGridSize === 'number') setGridSize(s.vmGridSize)
      if (typeof s.vmDifficulty === 'string') setDifficulty(s.vmDifficulty as Difficulty)
      if (typeof s.vmTheme === 'string') setThemeName(s.vmTheme as ThemeName)
      if (typeof s.vmTimerMode === 'boolean') setTimerMode(s.vmTimerMode)
      if (typeof s.vmTimeLimit === 'number') setTimeLimit(s.vmTimeLimit)
      if (typeof s.vmTimeRemaining === 'number') setTimeRemaining(s.vmTimeRemaining)
      if (typeof s.vmWrongMoves === 'number') setWrongMoves(s.vmWrongMoves)
      if (typeof s.vmMoves === 'number') setMoveCount(s.vmMoves)
      if (typeof s.vmCompleted === 'boolean') setCompleted(s.vmCompleted)
      if (typeof s.vmCompletionTime === 'number') setCompletionTime(s.vmCompletionTime)
      if (typeof s.vmTimeUp === 'boolean') setTimeUp(s.vmTimeUp)
      if (typeof s.vmStartTime === 'number' || s.vmStartTime === null) {
        setStartTime(s.vmStartTime)
        if (s.vmStartTime === null) setElapsed(0)
      }
      if (Array.isArray(s.vmVisited)) setVisited(s.vmVisited)
      if (typeof s.vmGoalPos?.row === 'number') {
        setGoalPos(s.vmGoalPos as Pos)
      }
      if (typeof s.vmPlayerPos?.row === 'number') {
        setPlayerPos(s.vmPlayerPos as Pos)
      }
    })
    return () => unsub()
  }, [sessionId])

  const handleGenerateMaze = useCallback((diff?: Difficulty, newTheme?: ThemeName) => {
    const d = diff || difficulty
    const t = newTheme || themeName
    const size = DIFFICULTY_MAP[d]
    const { maze: newMaze, startPos, goalPos: gp } = generateMaze(size)

    const data: Record<string, unknown> = {
      'moduleState.vmMaze': newMaze,
      'moduleState.vmGridSize': size,
      'moduleState.vmDifficulty': d,
      'moduleState.vmTheme': t,
      'moduleState.vmStartPos': startPos,
      'moduleState.vmGoalPos': gp,
      'moduleState.vmPlayerPos': startPos,
      'moduleState.vmVisited': [],
      'moduleState.vmWrongMoves': 0,
      'moduleState.vmMoves': 0,
      'moduleState.vmCompleted': false,
      'moduleState.vmCompletionTime': 0,
      'moduleState.vmTimeUp': false,
      'moduleState.vmTimeRemaining': timerMode ? timeLimit : 0,
      'moduleState.vmStartTime': null,
    }

    writeToFirestore(data)
    setMaze(newMaze)
    setGridSize(size)
    setDifficulty(d)
    setThemeName(t)
    setPlayerPos(startPos)
    setGoalPos(gp)
    setVisited([])
    setWrongMoves(0)
    setMoveCount(0)
    setCompleted(false)
    setCompletionTime(0)
    setTimeUp(false)
    setStartTime(null)
    setElapsed(0)
    setBumpCell('')
    setMazeReady(true)
    mazeReadyRef.current = true
    if (timerMode) setTimeRemaining(timeLimit)
  }, [difficulty, themeName, timerMode, timeLimit, writeToFirestore])

  // Build a board only once Firestore has confirmed there isn't one already,
  // so a therapist rejoining mid-session never overwrites the live maze.
  useEffect(() => {
    if (isTherapist && snapshotLoaded && !mazeReadyRef.current) handleGenerateMaze()
  }, [isTherapist, snapshotLoaded, handleGenerateMaze])

  const handleDifficultyChange = (d: Difficulty) => {
    if (!isTherapist) return
    handleGenerateMaze(d)
  }

  const handleThemeChange = (t: ThemeName) => {
    if (!isTherapist) return
    writeToFirestore({ 'moduleState.vmTheme': t })
    setThemeName(t)
  }

  const handleNewMaze = () => handleGenerateMaze()

  const handleReset = () => {
    if (!isTherapist) return
    setPlayerPos(START)
    setVisited([])
    setWrongMoves(0)
    setMoveCount(0)
    setCompleted(false)
    setCompletionTime(0)
    setTimeUp(false)
    setStartTime(null)
    setElapsed(0)
    setBumpCell('')
    if (timerMode) setTimeRemaining(timeLimit)
    writeToFirestore({
      'moduleState.vmPlayerPos': START,
      'moduleState.vmVisited': [],
      'moduleState.vmWrongMoves': 0,
      'moduleState.vmMoves': 0,
      'moduleState.vmCompleted': false,
      'moduleState.vmCompletionTime': 0,
      'moduleState.vmTimeUp': false,
      'moduleState.vmTimeRemaining': timerMode ? timeLimit : 0,
      'moduleState.vmStartTime': null,
    })
  }

  const handleEnd = () => {
    if (!isTherapist || !mazeReady || completed) return
    const elapsedSeconds = startTime ? Math.floor((Date.now() - startTime) / 1000) : elapsed
    setCompleted(true)
    setCompletionTime(elapsedSeconds)
    setBumpCell('')
    if (timerRef.current) clearInterval(timerRef.current)
    if (elapsedRef.current) clearInterval(elapsedRef.current)
    writeToFirestore({
      'moduleState.vmCompleted': true,
      'moduleState.vmCompletionTime': elapsedSeconds,
      'moduleState.vmTimeUp': false,
    })
    logModuleEvent(sessionId, {
      module: 'maze',
      type: 'session_ended',
      detail: `Therapist ended the maze activity after ${elapsedSeconds}s (${wrongMoves} wrong moves, ${visited.length} cells visited)`,
      metrics: { errors: wrongMoves },
    })
  }

  const handleHarder = () => {
    const order: Difficulty[] = ['easy', 'medium', 'hard']
    const idx = order.indexOf(difficulty)
    if (idx < order.length - 1) {
      handleGenerateMaze(order[idx + 1])
    }
  }

  const movePlayer = useCallback((dir: Direction) => {
    if (!canInteract || completed || !mazeReady || timeUp) return

    const delta: Record<Direction, Pos> = {
      up: { row: -1, col: 0 },
      down: { row: 1, col: 0 },
      left: { row: 0, col: -1 },
      right: { row: 0, col: 1 },
    }

    const d = delta[dir]
    const target: Pos = { row: playerPos.row + d.row, col: playerPos.col + d.col }

    if (target.row < 0 || target.row >= gridSize || target.col < 0 || target.col >= gridSize) return

    const targetIdx = target.row * gridSize + target.col

    if (maze[targetIdx] === 1) {
      const newWrong = wrongMoves + 1
      setWrongMoves(newWrong)
      setBumpCell(`${playerPos.row}-${playerPos.col}`)
      setTimeout(() => setBumpCell(''), 250)
      writeToFirestore({ 'moduleState.vmWrongMoves': newWrong })
      return
    }

    const posKey = `${playerPos.row}-${playerPos.col}`
    const newVisited = [...visited, posKey].slice(-100)
    const newPos: Pos = { row: target.row, col: target.col }

    const firstMoveAt = startTime ? null : Date.now()
    if (firstMoveAt) setStartTime(firstMoveAt)

    const newMoves = moveCount + 1
    setVisited(newVisited)
    setPlayerPos(newPos)
    setMoveCount(newMoves)

    const isGoal = newPos.row === goalPos.row && newPos.col === goalPos.col

    if (isGoal) {
      const elapsedSeconds = startTime ? Math.floor((Date.now() - startTime) / 1000) : 0
      setCompleted(true)
      setCompletionTime(elapsedSeconds)
      setBumpCell('')

      const extra = shortestMoves > 0 ? Math.max(0, newMoves - shortestMoves) : 0
      if (extra === 0) {
        staadPraise(voiceLangRef.current, 'Amazing! You found the shortest way out!')
      } else {
        staadSpeak({
          text: extraMovesLine(voiceLangRef.current, extra),
          language: voiceLangRef.current,
          type: 'feedback',
        })
      }

      writeToFirestore({
        'moduleState.vmPlayerPos': newPos,
        'moduleState.vmVisited': newVisited,
        'moduleState.vmCompleted': true,
        'moduleState.vmCompletionTime': elapsedSeconds,
        'moduleState.vmWrongMoves': wrongMoves,
        'moduleState.vmMoves': newMoves,
        'moduleState.vmTimeUp': false,
      })
      logModuleEvent(sessionId, {
        module: 'maze',
        type: 'maze_solved',
        detail:
          `${extra === 0 ? 'Solved the maze on the shortest path' : `Reached the exit with ${extra} extra move${extra === 1 ? '' : 's'} (not the shortest path)`}` +
          ` — ${newMoves} moves vs ${shortestMoves} shortest, ${elapsedSeconds}s, ${wrongMoves} wall bump${wrongMoves === 1 ? '' : 's'}`,
        metrics: { errors: wrongMoves },
      })
    } else {
      writeToFirestore({
        'moduleState.vmPlayerPos': newPos,
        'moduleState.vmVisited': newVisited,
        'moduleState.vmMoves': newMoves,
        ...(firstMoveAt ? { 'moduleState.vmStartTime': firstMoveAt } : {}),
      })
    }
  }, [canInteract, completed, mazeReady, timeUp, playerPos, gridSize, maze, wrongMoves, moveCount, shortestMoves, visited, goalPos, startTime, writeToFirestore, sessionId])

  const movePlayerRef = useRef(movePlayer)
  movePlayerRef.current = movePlayer

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return
      const dirMap: Record<string, Direction> = {
        ArrowUp: 'up',
        ArrowDown: 'down',
        ArrowLeft: 'left',
        ArrowRight: 'right',
      }
      const dir = dirMap[e.key]
      if (dir) {
        e.preventDefault()
        movePlayerRef.current(dir)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  const swipeStartRef = useRef<{ x: number; y: number } | null>(null)

  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length > 0) {
      swipeStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY }
    }
  }

  const handleTouchEnd = (e: React.TouchEvent) => {
    const start = swipeStartRef.current
    if (!start) return
    swipeStartRef.current = null

    const dx = e.changedTouches[0].clientX - start.x
    const dy = e.changedTouches[0].clientY - start.y
    const minSwipe = 30

    if (Math.abs(dx) < minSwipe && Math.abs(dy) < minSwipe) return

    if (Math.abs(dx) > Math.abs(dy)) {
      movePlayerRef.current(dx > 0 ? 'right' : 'left')
    } else {
      movePlayerRef.current(dy > 0 ? 'down' : 'up')
    }
  }

  // Therapist timer countdown
  useEffect(() => {
    if (!isTherapist || !timerMode || !mazeReady || completed || timeUp) {
      if (timerRef.current) {
        clearInterval(timerRef.current)
        timerRef.current = undefined
      }
      return
    }

    timerRef.current = setInterval(() => {
      const next = timeRemainingRef.current - 1
      if (next <= 0) {
        clearInterval(timerRef.current)
        timerRef.current = undefined
        setTimeRemaining(0)
        setTimeUp(true)
        writeToFirestore({
          'moduleState.vmTimeRemaining': 0,
          'moduleState.vmTimeUp': true,
        })
      } else {
        setTimeRemaining(next)
        writeToFirestore({ 'moduleState.vmTimeRemaining': next })
      }
    }, 1000)

    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current)
        timerRef.current = undefined
      }
    }
  }, [isTherapist, timerMode, mazeReady, completed, timeUp, writeToFirestore])

  // Elapsed time counter for stats bar
  useEffect(() => {
    if (!startTime || completed) {
      if (elapsedRef.current) {
        clearInterval(elapsedRef.current)
        elapsedRef.current = undefined
      }
      return
    }
    elapsedRef.current = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startTime) / 1000))
    }, 1000)
    return () => {
      if (elapsedRef.current) clearInterval(elapsedRef.current)
    }
  }, [startTime, completed])

  // Cleanup
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
      if (elapsedRef.current) clearInterval(elapsedRef.current)
    }
  }, [])

  /* ===================== Presentation ===================== */

  /** White pill with a 1px hairline border; `accent` drives the selected look. */
  const pill = (active: boolean, accent: string, tint: string): React.CSSProperties => ({
    display: 'flex',
    alignItems: 'center',
    gap: 7,
    padding: '9px 14px',
    borderRadius: 14,
    border: `1.5px solid ${active ? accent : UI.border}`,
    background: active ? tint : UI.card,
    color: active ? accent : UI.ink,
    fontSize: 16.5,
    fontWeight: 600,
    letterSpacing: -0.1,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    boxShadow: UI.shadow,
    transition: 'border-color 0.15s, background 0.15s, box-shadow 0.15s, transform 0.12s',
  })

  const microLabel: React.CSSProperties = {
    fontSize: 13.5,
    fontWeight: 700,
    letterSpacing: 0.7,
    textTransform: 'uppercase',
    color: UI.muted,
  }

  /* ---- Settings row: segmented difficulty · theme · timer · new maze ---- */
  const settingsRow = (
    <div
      style={{
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexWrap: 'wrap',
        gap: 10,
        paddingBottom: 8,
      }}
    >
      {/* Difficulty — one segmented card, name stacked over grid size */}
      <div
        style={{
          display: 'flex',
          background: UI.card,
          border: `1px solid ${UI.border}`,
          borderRadius: 16,
          padding: 3,
          gap: 3,
          boxShadow: UI.shadow,
        }}
      >
        {DIFFICULTY_LABELS.map((d) => {
          const active = difficulty === d.key
          return (
            <button
              key={d.key}
              className="vm-pill"
              onClick={() => handleDifficultyChange(d.key)}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 1,
                minWidth: 78,
                padding: '7px 14px',
                borderRadius: 13,
                border: `1.5px solid ${active ? UI.coral : 'transparent'}`,
                background: active ? UI.coralSoft : 'transparent',
                cursor: 'pointer',
                transition: 'all 0.15s',
              }}
            >
              <span style={{ fontSize: 16.5, fontWeight: 700, color: active ? UI.coralInk : UI.ink, letterSpacing: -0.2 }}>
                {d.label}
              </span>
              <span style={{ fontSize: 13.5, fontWeight: 600, color: active ? UI.coral : UI.muted }}>
                {d.size}
              </span>
            </button>
          )
        })}
      </div>

      {/* Theme — selected pill takes a blue outline */}
      <div style={{ display: 'flex', gap: 8 }}>
        {THEME_LIST.map((t) => {
          const active = themeName === t.key
          const { Icon } = t
          return (
            <button
              key={t.key}
              className="vm-pill"
              onClick={() => handleThemeChange(t.key)}
              style={pill(active, UI.blue, UI.blueSoft)}
            >
              <Icon size={15} strokeWidth={2.2} color={active ? UI.blue : t.tint} />
              <span style={{ color: active ? UI.blue : UI.ink }}>{t.label}</span>
            </button>
          )
        })}
      </div>

      {/* Timer toggle (+ limit chips once enabled) */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <button
          className="vm-pill"
          onClick={() => {
            const next = !timerMode
            const remaining = next ? timeLimit : 0
            setTimerMode(next)
            setTimeRemaining(remaining)
            setTimeUp(false)
            writeToFirestore({
              'moduleState.vmTimerMode': next,
              'moduleState.vmTimeRemaining': remaining,
              'moduleState.vmTimeUp': false,
            })
          }}
          style={pill(timerMode, UI.blue, UI.blueSoft)}
        >
          <Timer size={15} strokeWidth={2.2} color={timerMode ? UI.blue : UI.inkSoft} />
          Timer {timerMode ? 'On' : 'Off'}
        </button>
        {timerMode && TIME_LIMITS.map((t) => (
          <button
            key={t}
            className="vm-pill"
            onClick={() => {
              setTimeLimit(t)
              setTimeRemaining(t)
              setTimeUp(false)
              writeToFirestore({
                'moduleState.vmTimeLimit': t,
                'moduleState.vmTimeRemaining': t,
                'moduleState.vmTimeUp': false,
              })
            }}
            style={{ ...pill(timeLimit === t, UI.blue, UI.blueSoft), padding: '9px 12px' }}
          >
            {t}s
          </button>
        ))}
      </div>

      {/* Reset maze */}
      <button className="vm-pill" onClick={handleReset} style={pill(false, UI.blue, UI.blueSoft)} title="Reset to start position">
        <RotateCcw size={15} strokeWidth={2.2} color={UI.inkSoft} />
        Reset
      </button>

      {/* New maze */}
      <button className="vm-pill" onClick={handleNewMaze} style={pill(false, UI.blue, UI.blueSoft)} title="Generate new maze">
        <Box size={15} strokeWidth={2.2} color={UI.inkSoft} />
        New Maze
      </button>

      {/* End */}
      {!completed && (
        <button
          className="vm-pill"
          onClick={handleEnd}
          style={pill(false, UI.coral, UI.coralSoft)}
          title="End maze activity"
        >
          <Square size={14} strokeWidth={2.2} color={UI.coralInk} />
          <span style={{ color: UI.coralInk }}>End</span>
        </button>
      )}
    </div>
  )

  /* ---- Compact stats line ---- */
  const statItem = (icon: React.ReactNode, text: string, tone: string = UI.inkSoft) => (
    <span style={{ display: 'flex', alignItems: 'center', gap: 6, color: tone, fontSize: 16, fontWeight: 600 }}>
      {icon}
      <span style={{ fontVariantNumeric: 'tabular-nums' }}>{text}</span>
    </span>
  )

  const divider = <span style={{ width: 1, height: 12, background: UI.border, display: 'inline-block' }} />

  const statsRow = (
    <div
      style={{
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 14,
        padding: '2px 0 10px',
      }}
    >
      {statItem(<Timer size={14} strokeWidth={2.2} color={UI.muted} />, formatTime(elapsed))}
      {divider}
      {statItem(<Ban size={14} strokeWidth={2.2} color={UI.muted} />, `${wrongMoves} wrong`)}
      {divider}
      {statItem(
        <Footprints size={14} strokeWidth={2.2} color={UI.muted} />,
        shortestMoves > 0 ? `${moveCount} / ${shortestMoves} moves` : `${moveCount} moves`,
      )}
      {divider}
      {statItem(<Route size={14} strokeWidth={2.2} color={extraMoves > 0 ? UI.coralInk : UI.muted} />, `${extraMoves} extra`)}
      {timerMode && !completed && !timeUp && (
        <>
          {divider}
          <span
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '4px 11px',
              borderRadius: 999,
              border: `1px solid ${timeRemaining <= 10 ? UI.coral : UI.border}`,
              background: timeRemaining <= 10 ? UI.coralSoft : UI.card,
              color: timeRemaining <= 10 ? UI.coralInk : UI.ink,
              fontSize: 16,
              fontWeight: 700,
              fontVariantNumeric: 'tabular-nums',
              animation: timeRemaining <= 10 ? 'vmTimerPulse 1s ease infinite' : 'none',
            }}
          >
            <Timer size={13} strokeWidth={2.4} color={timeRemaining <= 10 ? UI.coralInk : UI.inkSoft} />
            {formatTime(timeRemaining)}
          </span>
        </>
      )}
    </div>
  )

  /* ---- The board, drawn as one SVG so it always scales to fit its box ----
     viewBox is gridSize×gridSize user units (1 unit = 1 cell) and
     preserveAspectRatio="xMidYMid meet" guarantees it letterboxes rather than
     overflowing, whatever shape the remaining canvas ends up. */
  const trailPoints = [...visited, `${playerPos.row}-${playerPos.col}`].map((k) => {
    const [r, c] = k.split('-').map(Number)
    return { r, c }
  }).filter((p) => Number.isFinite(p.r) && Number.isFinite(p.c))

  const trailPath = trailPoints.length > 1
    ? trailPoints.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.c + 0.5} ${p.r + 0.5}`).join(' ')
    : ''

  const isBumping = bumpCell === `${playerPos.row}-${playerPos.col}`
  const playerOnGoal = playerPos.row === goalPos.row && playerPos.col === goalPos.col
  // The therapist's End button also sets `completed`, without the goal reached.
  const reachedGoal = playerOnGoal

  const board = (
    <svg
      viewBox={`0 0 ${gridSize} ${gridSize}`}
      preserveAspectRatio="xMidYMid meet"
      style={{ width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
    >
      <defs>
        <radialGradient id="vmGoalGlow">
          <stop offset="0%" stopColor={UI.green} stopOpacity="0.45" />
          <stop offset="55%" stopColor={UI.green} stopOpacity="0.16" />
          <stop offset="100%" stopColor={UI.green} stopOpacity="0" />
        </radialGradient>
        <radialGradient id="vmStartGlow">
          <stop offset="0%" stopColor={UI.coral} stopOpacity="0.40" />
          <stop offset="55%" stopColor={UI.coral} stopOpacity="0.14" />
          <stop offset="100%" stopColor={UI.coral} stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* Corridor surface */}
      <rect x={0} y={0} width={gridSize} height={gridSize} rx={0.34} fill={theme.corridor} />

      {/* Walls — each cell its own rounded navy block, leaving hairline seams */}
      {maze.map((cell, idx) => {
        if (cell !== 1) return null
        const r = Math.floor(idx / gridSize)
        const c = idx % gridSize
        return (
          <rect
            key={idx}
            x={c + 0.03}
            y={r + 0.03}
            width={0.94}
            height={0.94}
            rx={0.2}
            fill={theme.wall}
            stroke={theme.wallEdge}
            strokeWidth={0.015}
          />
        )
      })}

      {/* Traversed trail — soft continuous underlay + coral dots on top */}
      {trailPath && (
        <>
          <path
            d={trailPath}
            fill="none"
            stroke="rgba(255,90,95,0.20)"
            strokeWidth={0.10}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d={trailPath}
            fill="none"
            stroke={UI.coral}
            strokeWidth={0.13}
            strokeLinecap="round"
            strokeDasharray="0.001 0.26"
          />
        </>
      )}

      {/* Start marker */}
      <g transform={`translate(${START.col} ${START.row})`}>
        <circle cx={0.5} cy={0.5} r={0.95} fill="url(#vmStartGlow)" />
        <rect x={0.08} y={0.08} width={0.84} height={0.84} rx={0.25} fill={UI.coral} />
        <rect x={0.35} y={0.35} width={0.3} height={0.3} rx={0.09} fill="#ffffff" />
      </g>

      {/* Goal — glowing green flag cell */}
      <g transform={`translate(${goalPos.col} ${goalPos.row})`}>
        <circle cx={0.5} cy={0.5} r={1} fill="url(#vmGoalGlow)" />
        <rect
          x={0.06}
          y={0.06}
          width={0.88}
          height={0.88}
          rx={0.25}
          fill="rgba(63,174,106,0.22)"
          stroke={UI.green}
          strokeWidth={0.045}
        />
        <path d="M0.36 0.24 L0.36 0.78" stroke={UI.greenInk} strokeWidth={0.075} strokeLinecap="round" />
        <path d="M0.4 0.27 L0.72 0.4 L0.4 0.53 Z" fill={UI.green} />
      </g>

      {/* Player — cheerful sprite; glides between cells, squashes on a wall bump */}
      <g
        style={{
          transform: `translate(${playerPos.col}px, ${playerPos.row}px)`,
          transition: 'transform 0.14s ease',
        }}
      >
        <g className={isBumping ? 'vm-bump' : undefined} style={{ transformOrigin: '0.5px 0.5px' }}>
          <rect
            x={0.14}
            y={0.14}
            width={0.72}
            height={0.72}
            rx={0.22}
            fill={playerOnGoal ? '#2f9457' : UI.green}
            stroke="#ffffff"
            strokeWidth={0.06}
          />
          <circle cx={0.38} cy={0.42} r={0.075} fill="#ffffff" />
          <circle cx={0.62} cy={0.42} r={0.075} fill="#ffffff" />
          <path
            d="M0.37 0.60 Q0.5 0.72 0.63 0.60"
            fill="none"
            stroke="#ffffff"
            strokeWidth={0.055}
            strokeLinecap="round"
          />
        </g>
      </g>
    </svg>
  )

  /* ---- D-pad: large white keys with soft shadows ---- */
  const KEY = 62
  const arrowFor = (d: Direction) => {
    const props = { size: 24, strokeWidth: 2.4, color: UI.ink } as const
    if (d === 'up') return <ArrowUp {...props} />
    if (d === 'down') return <ArrowDown {...props} />
    if (d === 'left') return <ArrowLeft {...props} />
    return <ArrowRight {...props} />
  }

  const dpad = (
    <div style={{ flexShrink: 0, position: 'relative' }}>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: `repeat(3, ${KEY}px)`,
          gridTemplateRows: `repeat(3, ${KEY}px)`,
          gap: 12,
        }}
      >
        {(['', 'up', '', 'left', '', 'right', '', 'down', ''] as const).map((dir, i) => {
          const d = dir as Direction | ''
          if (!d) return <div key={i} />
          return (
            <button
              key={i}
              className="vm-key"
              aria-label={d}
              disabled={!canInteract}
              onPointerDown={(e) => { e.preventDefault(); movePlayer(d) }}
              style={{
                width: KEY,
                height: KEY,
                borderRadius: 18,
                background: UI.card,
                border: `1px solid ${UI.border}`,
                boxShadow: UI.shadowKey,
                cursor: canInteract ? 'pointer' : 'not-allowed',
                opacity: canInteract ? 1 : 0.45,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 0,
                outline: 'none',
                touchAction: 'manipulation',
                transition: 'transform 0.1s ease, box-shadow 0.15s ease',
              }}
            >
              {arrowFor(d)}
            </button>
          )
        })}
      </div>

      {/* Light lock scrim — dark text on a light surface, never the reverse */}
      {!canInteract && mazeReady && !completed && !timeUp && (
        <div
          style={{
            position: 'absolute',
            inset: -6,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 5,
            borderRadius: 20,
            background: 'rgba(255,255,255,0.72)',
            backdropFilter: 'blur(2px)',
          }}
        >
          <span
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 12px',
              borderRadius: 12,
              background: UI.card,
              border: `1px solid ${UI.border}`,
              boxShadow: UI.shadow,
              fontSize: 14,
              fontWeight: 700,
              color: UI.inkSoft,
              textAlign: 'center',
              maxWidth: 150,
              lineHeight: 1.3,
            }}
          >
            <Lock size={13} strokeWidth={2.4} color={UI.muted} />
            Therapist is controlling
          </span>
        </div>
      )}
    </div>
  )

  /* ---- Result overlays: a white card on a light scrim ---- */
  const overlayShell = (children: React.ReactNode) => (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 10,
        padding: 20,
        borderRadius: 20,
        background: 'rgba(255,255,255,0.82)',
        backdropFilter: 'blur(3px)',
      }}
    >
      <div
        style={{
          background: UI.card,
          border: `1px solid ${UI.border}`,
          borderRadius: 20,
          boxShadow: '0 14px 40px rgba(20,30,40,0.12)',
          padding: '22px 30px',
          textAlign: 'center',
          maxWidth: 340,
        }}
      >
        {children}
      </div>
    </div>
  )

  const solidBtn = (bg: string): React.CSSProperties => ({
    padding: '10px 18px',
    borderRadius: 12,
    border: 'none',
    background: bg,
    color: '#ffffff',
    fontSize: 16.5,
    fontWeight: 700,
    cursor: 'pointer',
    boxShadow: UI.shadowKey,
  })

  const ghostBtn: React.CSSProperties = {
    padding: '10px 18px',
    borderRadius: 12,
    border: `1px solid ${UI.border}`,
    background: UI.card,
    color: UI.ink,
    fontSize: 16.5,
    fontWeight: 700,
    cursor: 'pointer',
    boxShadow: UI.shadow,
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 420, flex: 1 }}>
      <style>{`
        @keyframes vmBump {
          0%, 100% { transform: scale(1); }
          40% { transform: scale(0.82); }
          70% { transform: scale(1.06); }
        }
        @keyframes vmTimerPulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.45; }
        }
        .vm-bump { animation: vmBump 0.25s ease; }
        .vm-pill:hover { transform: translateY(-1px); }
        .vm-key:hover:not(:disabled) { transform: translateY(-2px); box-shadow: 0 10px 22px rgba(20,30,40,0.14); }
        .vm-key:active:not(:disabled) { transform: translateY(1px); box-shadow: 0 3px 8px rgba(20,30,40,0.12); }
      `}</style>

      {isTherapist && settingsRow}
      {mazeReady && statsRow}

      {/* No maze yet */}
      {!mazeReady && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div
            style={{
              background: UI.card,
              border: `1px solid ${UI.border}`,
              borderRadius: 20,
              boxShadow: UI.shadow,
              padding: '26px 32px',
              textAlign: 'center',
            }}
          >
            <div style={{ ...microLabel, marginBottom: 10 }}>Virtual Maze</div>
            {isTherapist ? (
              <>
                <div style={{ fontSize: 17.5, fontWeight: 700, color: UI.ink, marginBottom: 14 }}>
                  Pick a difficulty, then build the board.
                </div>
                <button onClick={() => handleGenerateMaze()} style={solidBtn(UI.ink)}>
                  Generate Maze
                </button>
              </>
            ) : (
              <div style={{ fontSize: 16.5, fontWeight: 600, color: UI.inkSoft }}>
                Waiting for your therapist to set up the maze…
              </div>
            )}
          </div>
        </div>
      )}

      {/* Play area: board card on the left, D-pad alongside. The canvas is wide
          and short, so keeping the controls beside the board gives the maze the
          full remaining height. */}
      {mazeReady && (
        <div
          style={{
            flex: 1,
            minHeight: 320,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 28,
          }}
        >
          <div
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
            style={{
              position: 'relative',
              height: '100%',
              aspectRatio: '1',
              maxWidth: '100%',
              minWidth: 0,
              boxSizing: 'border-box',
              background: theme.board,
              border: `1px solid ${UI.border}`,
              borderRadius: 20,
              boxShadow: UI.shadow,
              padding: 14,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {board}

            {completed && !timeUp && overlayShell(
              <>
                <div style={{ fontSize: 23.5, fontWeight: 800, color: UI.ink, letterSpacing: -0.4, marginBottom: 4 }}>
                  {reachedGoal ? 'Maze complete' : 'Maze ended'}
                </div>
                {reachedGoal && (
                  <>
                    <div style={{ fontSize: 21, marginBottom: 8 }}>{getRating(extraMoves).stars}</div>
                    <div style={{ fontSize: 16.5, fontWeight: 700, color: extraMoves === 0 ? UI.greenInk : UI.coralInk, marginBottom: 12 }}>
                      {getRating(extraMoves).text}
                    </div>
                  </>
                )}
                <div style={{ display: 'flex', justifyContent: 'center', gap: 14, marginBottom: 18 }}>
                  <div>
                    <div style={microLabel}>Time</div>
                    <div style={{ fontSize: 18.5, fontWeight: 800, color: UI.ink, fontVariantNumeric: 'tabular-nums' }}>
                      {formatTime(completionTime)}
                    </div>
                  </div>
                  <div style={{ width: 1, background: UI.border }} />
                  <div>
                    <div style={microLabel}>Moves</div>
                    <div style={{ fontSize: 18.5, fontWeight: 800, color: UI.ink, fontVariantNumeric: 'tabular-nums' }}>
                      {shortestMoves > 0 ? `${moveCount} / ${shortestMoves}` : moveCount}
                    </div>
                  </div>
                  <div style={{ width: 1, background: UI.border }} />
                  <div>
                    <div style={microLabel}>Extra moves</div>
                    <div style={{ fontSize: 18.5, fontWeight: 800, color: extraMoves > 0 ? UI.coralInk : UI.ink, fontVariantNumeric: 'tabular-nums' }}>
                      {extraMoves}
                    </div>
                  </div>
                  <div style={{ width: 1, background: UI.border }} />
                  <div>
                    <div style={microLabel}>Wrong moves</div>
                    <div style={{ fontSize: 18.5, fontWeight: 800, color: UI.ink, fontVariantNumeric: 'tabular-nums' }}>
                      {wrongMoves}
                    </div>
                  </div>
                </div>
                {isTherapist && (
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
                    <button onClick={() => { handleGenerateMaze() }} style={solidBtn(UI.green)}>
                      New Maze
                    </button>
                    {difficulty !== 'hard' && (
                      <button onClick={handleHarder} style={ghostBtn}>
                        Harder
                      </button>
                    )}
                  </div>
                )}
              </>
            )}

            {timeUp && overlayShell(
              <>
                <div style={{ fontSize: 23.5, fontWeight: 800, color: UI.coralInk, letterSpacing: -0.4, marginBottom: 12 }}>
                  Time&rsquo;s up
                </div>
                <div style={{ display: 'flex', justifyContent: 'center', gap: 14, marginBottom: 18 }}>
                  <div>
                    <div style={microLabel}>Wrong moves</div>
                    <div style={{ fontSize: 18.5, fontWeight: 800, color: UI.ink, fontVariantNumeric: 'tabular-nums' }}>
                      {wrongMoves}
                    </div>
                  </div>
                  <div style={{ width: 1, background: UI.border }} />
                  <div>
                    <div style={microLabel}>Cells visited</div>
                    <div style={{ fontSize: 18.5, fontWeight: 800, color: UI.ink, fontVariantNumeric: 'tabular-nums' }}>
                      {visited.length}
                    </div>
                  </div>
                </div>
                {isTherapist && (
                  <button onClick={() => { handleGenerateMaze() }} style={solidBtn(UI.ink)}>
                    Try Again
                  </button>
                )}
              </>
            )}
          </div>

          {dpad}
        </div>
      )}
    </div>
  )
}
