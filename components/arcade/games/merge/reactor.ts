export const directions = ["left", "up", "down", "right"] as const
export type ReactorDirection = typeof directions[number]
export type ReactorAction = ReactorDirection | "undo"
const layouts = [
  [2,4,0,2, 2,8,2,0, 8,16,8,2, 4,8,2,4],
  [0,2,8,4, 2,4,2,8, 8,2,16,0, 2,4,8,2],
  [2,4,2,0, 8,2,8,4, 2,16,2,8, 4,0,4,2],
  [4,8,2,4, 2,4,8,2, 0,2,16,4, 8,0,2,2]
]
export const levels = 8

export function spec(level: number) {
  const scale = 2 ** Math.floor((level - 1) / 2)
  const turns = [24, 22, 20, 19, 17, 16, 15, 13][level - 1]
  return { target: 64 * scale, unit: 2 * scale, turns }
}

type ReactorCell = { value: number; origins: number[] }
export type Slide = {
  grid: number[]
  score: number
  depth: number
  merges: number
  changed: boolean
  destinations: number[]
}

export function slide(board: number[], direction: ReactorDirection): Slide {
  const grid = Array<number>(16).fill(0)
  const destinations = Array<number>(16).fill(-1)
  let score = 0, depth = 0, merges = 0
  for (let line = 0; line < 4; line++) {
    const ids = [0,1,2,3].map(i => direction === "left" || direction === "right" ? line * 4 + i : i * 4 + line)
    if (direction === "right" || direction === "down") ids.reverse()
    let cells: ReactorCell[] = ids.filter(i => board[i]).map(i => ({ value: board[i], origins: [i] }))
    // Each wave pairs from the leading edge. Newly made tiles can fuse
    // again in the following wave, never twice in the same wave.
    for (let wave = 1; cells.length > 1; wave++) {
      const next: ReactorCell[] = []
      for (let i = 0; i < cells.length; i++) {
        const a = cells[i], b = cells[i + 1]
        if (b && a.value === b.value) {
          const value = a.value * 2
          next.push({ value, origins: [...a.origins, ...b.origins] })
          score += value * wave
          depth = Math.max(depth, wave)
          merges++
          i++
        } else next.push(a)
      }
      if (next.length === cells.length) break
      cells = next
    }
    cells.forEach((cell, i) => {
      grid[ids[i]] = cell.value
      for (const origin of cell.origins) destinations[origin] = ids[i]
    })
  }
  return { grid, score, depth, merges, destinations, changed: grid.some((v, i) => v !== board[i]) }
}

type Core = {
  level: number
  grid: number[]
  turns: number
  score: number
  seed: number
  depth: number
  gained: number
  spawn: number
  peak: number
}
type Reactor = Core & {
  phase: "playing" | "won" | "lost"
  undo: Core | null
  spent: boolean
}

function start(level: number, seed: number): Reactor {
  const { unit, turns } = spec(level)
  const grid = layouts[(level - 1) % layouts.length].map(v => v * unit / 2)
  if (level > 4) grid.reverse()
  return { level, grid, turns, score: 0, seed, depth: 0, gained: 0, spawn: -1,
    peak: 0, phase: "playing", undo: null, spent: false }
}

function play(s: Reactor, action: ReactorAction): Reactor {
  if (s.phase !== "playing") return s
  if (action === "undo") {
    return s.undo ? { ...s.undo, phase: "playing", undo: null, spent: true } : s
  }
  const { unit, target } = spec(s.level)
  const move = slide(s.grid, action)
  if (!move.changed) return s
  const { grid, depth } = move
  const free = grid.flatMap((v, i) => v ? [] : [i])
  const seed = (Math.imul(s.seed, 1664525) + 1013904223) >>> 0
  const spawn = free[Math.floor(seed / 4294967296 * free.length)]
  // Multi-wave reactions inject a fourfold fuel cell. Two independent
  // fusions in one swipe produce a double cell.
  grid[spawn] = unit * (depth >= 2 ? 4 : move.merges >= 2 ? 2 : 1)
  const turns = s.turns - 1
  const won = Math.max(...grid) >= target
  const stuck = !won && (!turns || !directions.some(d => slide(grid, d).changed))
  const gained = move.score + (won ? turns * unit * 2 : 0)
  const { undo: _previous, ...snapshot } = s
  return {
    ...s, seed, grid, turns, depth, gained, spawn, peak: Math.max(s.peak, depth),
    score: s.score + gained, phase: won ? "won" : stuck ? "lost" : "playing",
    undo: s.spent || won || stuck ? null : snapshot
  }
}

export type ReactorRun = { state: Reactor; best: number; initialBest: number; initial: number; history: string }

export function newRun(level = 1, best = 0, initial = Math.floor(Math.random() * 4294967296)): ReactorRun {
  return { state: start(level, initial), initial, history: "", best, initialBest: best }
}

const commands: ReactorAction[] = [...directions, "undo"]
export function advance(run: ReactorRun, action: ReactorAction): ReactorRun {
  const state = play(run.state, action)
  if (state === run.state) return run
  // Only the current route and records from previous rounds count after undo.
  return { ...run, state, best: Math.max(state.score, run.initialBest),
    history: run.history + commands.indexOf(action) }
}

export function encode(run: ReactorRun) {
  return JSON.stringify({ v: 1, level: run.state.level, seed: run.initial, best: run.best, moves: run.history,
    initialBest: run.initialBest === run.best ? undefined : run.initialBest })
}

export function restore(raw: string | null): ReactorRun {
  try {
    if (raw && raw.length < 512) {
      const { v, level, seed, best, moves, initialBest = best } = JSON.parse(raw)
      const valid = (n: number, max: number) => Number.isInteger(n) && n >= 0 && n <= max
      if (v === 1 && valid(level, levels) && level > 0 && valid(seed, 4294967295) &&
          valid(best, 100000) && typeof moves === "string" && moves.length <= 26 && /^[0-4]*$/.test(moves)) {
        if (!valid(initialBest, best)) return newRun()
        let run = newRun(level, initialBest, seed)
        for (const code of moves) {
          const next = advance(run, commands[Number(code)])
          if (next === run) return newRun()
          run = next
        }
        if (run.best === best) return run
      }
    }
    return newRun()
  } catch {
    // A corrupt or obsolete save starts a new round.
    return newRun()
  }
}
