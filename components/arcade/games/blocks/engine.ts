export const SIZE = 7
export const TARGET = 7
export const LIMIT = 12
export const COLORS = 5
const AREA = SIZE * SIZE
const patterns = [
  "111", "10/11", "11/11", "111/010", "111/100", "110/011", "11", "1111",
  "010/111/010", "111/101", "11111", "100/100/111", "111/110", "111/111", "111/111/111",
]

// A piece's origin is the top left of its bounding box, even for hollow corners.
export type Shape = { w: number; h: number; cells: number[] }
function shape(rows: string[]): Shape {
  const cells: number[] = []
  rows.forEach((row, y) => [...row].forEach((value, x) => {
    if (value === "1") cells.push(y * SIZE + x)
  }))
  return { w: rows[0].length, h: rows.length, cells }
}

const rotations = patterns.map(pattern => {
  let rows = pattern.split("/")
  const variants: Shape[] = []
  for (let i = 0; i < 4; i++) {
    const current = shape(rows)
    if (i > 0 && rows.join("/") === pattern) break
    // Keep each crate's identity across turns, especially the star on an elbow.
    const previous = variants[i - 1]
    if (previous) {
      current.cells = previous.cells.map(pos => (pos % SIZE) * SIZE + previous.h - 1 - Math.floor(pos / SIZE))
    }
    variants.push(current)
    rows = Array.from({ length: current.w }, (_, x) => rows.map(row => row[x]).reverse().join(""))
  }
  return variants
})

export type DockPiece = { kind: number; color: number; star: boolean; angle: number }
export type DockMove = { slot: number; angle: number; at: number }
export type DockWave = { lines: number; removed: { at: number; value: number }[] }
export type DockRound = {
  seed: number
  rng: number
  day: string
  grid: number[]
  tray: (DockPiece | null)[]
  moves: string
  score: number
  lines: number
  outcome: "playing" | "won" | "lost"
}
export const turns = (round: DockRound) => round.moves.length / 2
export const level = (round: DockRound) => round.day ? 1 : Math.min(5, 1 + Math.floor(turns(round) / 9))
export const variants = (piece: DockPiece) => rotations[piece.kind]
export const form = (piece: DockPiece, angle = piece.angle) => variants(piece)[angle]
export const cargo = (piece: DockPiece, index: number) =>
  piece.color + (piece.star && index === Math.floor(form(piece).cells.length / 2) ? COLORS : 0)

function random(state: { rng: number }, count: number) {
  let n = state.rng
  n ^= n << 13
  n ^= n >>> 17
  n ^= n << 5
  state.rng = n >>> 0
  return state.rng % count
}

function deal(round: DockRound) {
  const stage = level(round)
  const pool = round.day ? [0,1,2,3,4,5,7,8,9,10,11,12] :
    stage === 1 ? [0,1,2,3,4,5,6,7] :
    stage === 2 ? [0,1,2,3,4,5,7,8,9,10,11] :
    stage === 3 ? [1,2,3,4,5,7,8,9,10,11,12,13] :
    stage === 4 ? [2,3,4,5,8,9,10,11,12,13,14] : [3,5,8,9,10,11,12,13,14,14]
  const starSlot = turns(round) % 9 === 3 ? random(round, 3) : -1
  round.tray = [0,1,2].map(slot => {
    const kind = pool[random(round, pool.length)]
    return { kind, color: 1 + random(round, COLORS), star: slot === starSlot, angle: random(round, rotations[kind].length) }
  })
}

function opening(seed: number, day: string): DockRound {
  const round: DockRound = {
    seed, rng: seed, day, moves: "", score: 0, lines: 0, outcome: "playing",
    grid: Array<number>(AREA).fill(0), tray: [],
  }
  if (day) {
    // At least one clear route through each column. Never deal a full row.
    for (let x = 0; x < SIZE; x++) {
      const count = 2 + random(round, 3)
      const rows = [0,1,2,3,4,5,6].filter(y => y !== x)
      for (let j = 0; j < count; j++) {
        const y = rows.splice(random(round, rows.length), 1)[0]
        round.grid[y * SIZE + x] = 1 + random(round, COLORS)
      }
    }
    deal(round)
  } else {
    round.grid = [
      0,0,0,0,0,0,0,
      0,2,0,0,0,3,0,
      0,2,2,0,3,3,0,
      4,4,0,0,0,1,1,
      4,0,0,0,0,0,1,
      0,0,5,5,0,0,0,
      2,2,0,0,0,3,3,
    ]
    round.tray = [
      { kind: 0, color: 3, angle: 0, star: false },
      { kind: 1, color: 4, angle: 0, star: true },
      { kind: 3, color: 5, angle: 0, star: false },
    ]
  }
  return round
}

export function fits(grid: number[], s: Shape, at: number) {
  return Number.isInteger(at) && at >= 0 && at % SIZE + s.w <= SIZE &&
    at + (s.h - 1) * SIZE < AREA && s.cells.every(offset => grid[at + offset] === 0)
}

function fullLines(grid: number[]) {
  const lines: number[][] = []
  for (let n = 0; n < SIZE; n++) {
    let horizontal = true
    let vertical = true
    for (let i = 0; i < SIZE; i++) {
      if (!grid[n * SIZE + i]) horizontal = false
      if (!grid[i * SIZE + n]) vertical = false
    }
    if (horizontal) lines.push(Array.from({ length: SIZE }, (_, i) => n * SIZE + i))
    if (vertical) lines.push(Array.from({ length: SIZE }, (_, i) => i * SIZE + n))
  }
  return lines
}

// Resolve simultaneous crossings once. The growing set also visits newly hit stars.
function settle(grid: number[]) {
  const waves: DockWave[] = []
  let points = 0
  let lines = 0
  for (;;) {
    const complete = fullLines(grid)
    if (!complete.length) return { waves, points, lines }
    const hit = new Set(complete.flat())
    let stars = 0
    const removed = []
    for (const at of hit) {
      if (grid[at] > COLORS) {
        stars++
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const x = at % SIZE + dx
            const near = at + dy * SIZE + dx
            if (x >= 0 && x < SIZE && grid[near]) hit.add(near)
          }
        }
      }
      removed.push({ at, value: grid[at] })
      grid[at] = 0
    }
    lines += complete.length
    waves.push({ lines: complete.length, removed })
    points += (100 * complete.length ** 2 + 50 * stars) * waves.length
    for (let x = 0; x < SIZE; x++) {
      let dest = AREA - SIZE + x
      for (let i = dest; i >= 0; i -= SIZE) {
        if (grid[i]) {
          grid[dest] = grid[i]
          if (i !== dest) grid[i] = 0
          dest -= SIZE
        }
      }
    }
  }
}

function* possible(round: DockRound, slot: number) {
  const piece = round.tray[slot]
  if (!piece) return
  for (let angle = 0; angle < variants(piece).length; angle++) {
    const s = form(piece, angle)
    for (let at = AREA - 1; at >= 0; at--) {
      if (fits(round.grid, s, at)) yield { slot, at, angle }
    }
  }
}

export function firstMove(round: DockRound) {
  for (let slot = 0; slot < 3; slot++) {
    const move = possible(round, slot).next().value
    if (move) return move
  }
  return null
}

function resolve(round: DockRound, move: DockMove) {
  const piece = round.tray[move.slot]!
  const s = form(piece, move.angle)
  const grid = round.grid.slice()
  s.cells.forEach((offset, index) => { grid[move.at + offset] = cargo(piece, index) })
  const { waves, points, lines } = settle(grid)
  return { grid, waves, points: points + 5 * s.cells.length, lines }
}

// Prefer immediate clears, then fill narrow columns and keep the skyline low.
export function suggest(round: DockRound): DockMove | null {
  if (round.outcome !== "playing") return null
  let best: DockMove | null = null
  let value = -Infinity
  for (let slot = 0; slot < 3; slot++) {
    for (const move of possible(round, slot)) {
      const result = resolve(round, move)
      let rank = result.lines * 10000 + result.points + move.at
      for (let x = 0; x < SIZE; x++) {
        let height = 0
        for (let i = x; i < AREA; i += SIZE) {
          if (result.grid[i]) height++
          else if (height) rank -= 3
        }
        rank -= height * height * 2
      }
      if (rank > value) {
        value = rank
        best = move
      }
    }
  }
  return best
}

// Two characters per placement make saves reproducible without trusting serialized scores or grids.
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
export function play(round: DockRound, move: DockMove) {
  if (round.outcome !== "playing") return null
  const piece = round.tray[move.slot]
  if (!piece || !Number.isInteger(move.slot) || !Number.isInteger(move.angle)) return null
  const s = form(piece, move.angle)
  if (!s || !fits(round.grid, s, move.at)) return null
  const { grid, points, waves, lines } = resolve(round, move)
  const next: DockRound = {
    ...round, grid, tray: round.tray.slice(), score: round.score + points, lines: round.lines + lines,
    moves: round.moves + alphabet[move.slot * 4 + move.angle] + alphabet[move.at],
  }
  next.tray[move.slot] = null
  if (next.day && next.lines >= TARGET) {
    next.outcome = "won"
    next.score += (LIMIT - turns(next)) * 100
  } else if (next.day && turns(next) >= LIMIT) {
    next.outcome = "lost"
  } else {
    if (next.tray.every(p => !p)) deal(next)
    if (!firstMove(next)) next.outcome = "lost"
  }
  return { next, waves }
}

export function classic(seed: number) {
  return opening((seed >>> 0) || 1, "")
}

export function daily(day: string) {
  let seed = Number(day.replaceAll("-", "")) || 1
  // Accept a layout only after witnessing a legal solution from the initial deal.
  for (let trial = 0; trial < 24; trial++) {
    const start = opening(seed, day)
    let current = start
    while (current.outcome === "playing") {
      const move = suggest(current)
      if (!move) break
      current = play(current, move)!.next
    }
    if (current.outcome === "won") return start
    seed = (seed + 2654435761) >>> 0 || 1
  }
  return opening(20261227, day)
}

export function replay(start: DockRound, moves: unknown) {
  if (typeof moves !== "string" || moves.length % 2 !== 0 || moves.length > 20000 ||
      (start.day && moves.length > LIMIT * 2)) return null
  let round = start
  for (let i = 0; i < moves.length; i += 2) {
    const code = alphabet.indexOf(moves[i])
    const result = play(round, { slot: Math.floor(code / 4), angle: code % 4, at: alphabet.indexOf(moves[i + 1]) })
    if (!result) return null
    round = result.next
  }
  return round
}
