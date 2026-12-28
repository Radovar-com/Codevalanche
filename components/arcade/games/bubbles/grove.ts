import type { ArcadePoint } from "../../point.ts"
import { ArcadeError } from "../../../../lib/contracts/arcade/errors.ts"
export const stages = [
  ["aabbbaacc", "aabb..cc", ".aa...cc.", "..bb..c."],
  ["aac...caa", "accbbcca", ".bba.abb.", ".aa..aa.", "..c...c.."],
  ["bbacccabb", "baabbaab", "aa..c..aa", "c..cc..c", "cc..b..cc", "...bb..."],
  ["aa.bbb.cc", "addbbddc", ".dd.a.dd.", ".ccaacc.", "..bb.bb..", "..a..a.."],
  ["abccdccba", "aabddbaa", ".bb..cbb.", "..aa.cc.", "...addc..", "...bb..."],
  ["bbbcccddd", "baccccad", "aabb.bbaa", "aa.dd.aa", "cc.ddd.bb", "cc....bb", "a.......a"],
  ["aae...ebb", "aeeddeeb", "c..ddd..c", "cca..bcc", ".aa.e.bb.", ".bb.eeaa", "..b...a.."],
  ["ccdaaadcc", "cddbbddc", "ae.bbb.ea", "aee..eea", "bb.ccc.bb", ".ddccdd.", "..a.e.a..", "..aaee.."],
  ["abccdccba", "abbeebba", "ee.a.a.ee", ".caaddc.", ".ccb.bcc.", "ddbeebdd", "aa.ee..aa", "cc....cc"],
]

export const origin = { x: 180, y: 352 }
const ceiling = 56
const left = 36
const right = 324
export const limit = 8
const step = 36
type GroveBoard = (number | null)[]
type GroveMove = [angle: number, swap: boolean]
type GroveGame = {
  board: GroveBoard
  current: number
  next: number
  moves: GroveMove[]
  points: number
  combo: number
  status: "playing" | "won" | "lost"
}
export const allowance = [9, 10, 12, 14, 15, 16, 18, 19, 20]
export const clamp = (angle: number) => Math.round(Math.max(-68, Math.min(68, angle)))
export function aimAt(x: number, y: number) {
  return clamp(Math.atan2(x - origin.x, Math.max(origin.y - y, 1)) * 180 / Math.PI)
}

export function center(id: number): ArcadePoint {
  const row = Math.floor(id / 9)
  return { x: left + (id % 9 + (row % 2) / 2) * step, y: ceiling + row * step * Math.sqrt(3) / 2 }
}
function neighbors(id: number) {
  const row = Math.floor(id / 9)
  const col = id % 9
  const side = row % 2 ? 1 : -1
  const out: number[] = []
  for (const [r, c] of [[row, col - 1], [row, col + 1], [row - 1, col], [row + 1, col],
    [row - 1, col + side], [row + 1, col + side]]) {
    if (r >= 0 && r <= limit && c >= 0 && c < 9 - r % 2) out.push(r * 9 + c)
  }
  return out
}

function initial(rows: string[]) {
  const board: GroveBoard = Array(9 * (limit + 1)).fill(null)
  rows.forEach((row, i) => [...row].forEach((ch, j) => {
    if (ch !== ".") board[i * 9 + j] = ch.charCodeAt(0) - 97
  }))
  return board
}
function colors(board: GroveBoard) {
  return [...new Set(board.filter((v): v is number => v !== null))]
}
export function begin(level: number): GroveGame {
  const board = initial(stages[level])
  const palette = colors(board)
  return { board, current: palette[level % palette.length], next: palette[(level + 1) % palette.length],
    points: 0, combo: 0, moves: [], status: "playing" }
}

function connected(board: GroveBoard, roots: number[], color?: number) {
  const seen = new Set<number>()
  const stack = [...roots]
  while (stack.length) {
    const id = stack.pop()!
    if (seen.has(id) || board[id] === null || (color !== undefined && board[id] !== color)) continue
    seen.add(id)
    stack.push(...neighbors(id))
  }
  return seen
}

function resolve(before: GroveBoard, id: number, color: number) {
  const board = before.slice()
  board[id] = color
  const cluster = connected(board, [id], color)
  const popped: number[] = []
  const dropped: number[] = []
  if (cluster.size >= 3) {
    cluster.forEach(index => {
      board[index] = null
      popped.push(index)
    })
    const rooted = connected(board, Array.from({ length: 9 }, (_, i) => i))
    board.forEach((value, i) => {
      if (value !== null && !rooted.has(i)) {
        board[i] = null
        dropped.push(i)
      }
    })
  }
  return { board, popped, dropped }
}

// Exact ray / disc intersection up to the nearest wall or ceiling. Nearest
// vacant hex on the impacted bubble is also where the guide draws the ghost.
function trace(board: GroveBoard, angle: number) {
  const path = [origin]
  const rad = angle * Math.PI / 180
  let dx = Math.sin(rad)
  const dy = -Math.cos(rad)
  let { x, y } = origin
  for (;;) {
    const wall = dx === 0 ? Infinity : ((dx > 0 ? right : left) - x) / dx
    const roof = (ceiling - y) / dy
    let dist = Math.min(wall, roof)
    let hit = -1
    for (let i = 0; i < board.length; i++) {
      if (board[i] === null) continue
      const p = center(i)
      const u = p.x - x
      const v = p.y - y
      const along = dx * u + dy * v
      const disc = 34 * 34 - (u * dy - v * dx) ** 2
      if (along <= 0 || disc < 0) continue
      const t = along - Math.sqrt(disc)
      if (t >= 0 && t <= dist) {
        hit = i
        dist = t
      }
    }
    x += dx * dist
    y += dy * dist
    path.push({ x, y })
    if (hit === -1 && wall < roof) {
      dx = -dx
      continue
    }
    const candidates = hit < 0 ? [0,1,2,3,4,5,6,7,8] : neighbors(hit)
    let id = -1
    let best = Infinity
    for (const index of candidates) {
      if (board[index] !== null) continue
      const p = center(index)
      const d = Math.hypot(x - p.x, y - p.y)
      if (d < best) {
        id = index
        best = d
      }
    }
    if (id < 0) throw new ArcadeError("no_open_cell")
    path.push(center(id))
    return { path, id }
  }
}

export function play(level: number, state: GroveGame, move: GroveMove) {
  const [angle, swap] = move
  const color = swap ? state.next : state.current
  const { path, id } = trace(state.board, angle)
  const { board, popped, dropped } = resolve(state.board, id, color)
  const combo = popped.length ? state.combo + 1 : 0
  const moves = [...state.moves, move]
  const palette = colors(board)
  const leftOver = swap ? state.current : state.next
  const current = palette.includes(leftOver) ? leftOver : palette[(level + moves.length) % palette.length] ?? 0
  const options = palette.filter(c => c !== current)
  const next = options[(level * 3 + moves.length * 7) % options.length] ?? current
  const won = !palette.length
  const lost = moves.length >= allowance[level] || board.slice(9 * limit).some(v => v !== null)
  const gain = popped.length * 20 + dropped.length * 40 + Math.max(0, combo - 1) * 25
  const game: GroveGame = { board, moves, current, next, combo, points: state.points + gain +
    (won ? (allowance[level] - moves.length) * 50 + 500 : 0), status: won ? "won" : lost ? "lost" : "playing" }
  return { game, path, popped, dropped, color, id, gain }
}

export type GroveCampaign = { level: number; best: number[]; game: GroveGame }
export function fresh(): GroveCampaign {
  return { level: 0, best: stages.map(() => 0), game: begin(0) }
}
export function save(c: GroveCampaign) {
  return JSON.stringify({ v: 1, level: c.level, best: c.best, moves: c.game.moves })
}
export function restore(raw: string | null): GroveCampaign {
  try {
    const data = JSON.parse(raw ?? "null")
    if (data?.v !== 1 || !Array.isArray(data.best) || data.best.length !== stages.length ||
      !Number.isInteger(data.level) || !stages[data.level] || !Array.isArray(data.moves) ||
      data.moves.length > allowance[data.level]) return fresh()
    for (const [i, n] of data.best.entries()) {
      if (!Number.isInteger(n) || n < 0 || n > 10000 || n % 5 || (n && (n < 560 || (i && !data.best[i - 1])))) return fresh()
    }
    if (data.level && !data.best[data.level - 1]) return fresh()
    let game = begin(data.level)
    for (const move of data.moves) {
      if (game.status !== "playing" || !Array.isArray(move) || move.length !== 2 ||
        clamp(move[0]) !== move[0] || typeof move[1] !== "boolean") return fresh()
      game = play(data.level, game, [move[0], move[1]]).game
    }
    if (game.status === "won" && game.points > data.best[data.level]) return fresh()
    return { level: data.level, best: data.best, game }
  } catch { return fresh() }
}
