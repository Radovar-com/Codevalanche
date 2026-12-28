import { CELL_COUNT, CHARGE, SIZE } from "./contract.ts"
import type { BloomAction, GameState, BloomLevel, BloomPiece, BloomStatus, BloomTurn, BloomWave } from "./contract.ts"
import { exchanges, hasRun, plan } from "./engine-patterns.ts"
import type { Blast } from "./engine-patterns.ts"

const COLORS = 5
const MAX_WAVES = 24

// Mulberry32. Keep the stream position in every checkpoint so a resumed
// board, hint, animation speed or frame interruption cannot change the drops.
function pick(stream: GameState, count: number) {
  stream.seed = (stream.seed + 0x6d2b79f5) >>> 0
  let t = stream.seed
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * count)
}

function initialBoard(state: GameState): BloomPiece[] {
  const board: BloomPiece[] = []
  for (let i = 0; i < CELL_COUNT; i++) {
    const horizontal = i % SIZE >= 2 && board[i - 1].color === board[i - 2].color
    const vertical = i >= SIZE * 2 && board[i - SIZE].color === board[i - SIZE * 2].color
    const choices: number[] = []
    for (let c = 0; c < COLORS; c++) {
      if (horizontal && board[i - 1].color === c) continue
      if (vertical && board[i - SIZE].color === c) continue
      choices.push(c)
    }
    board.push({ color: choices[pick(state, choices.length)], special: "none" })
  }
  return board
}

// Preserve the pieces, objectives and remaining moves on a dead board.
// The final pattern guarantees a legal swap (1 ↔ 8) even if an unusual
// distribution of colors cannot be rearranged into a stable board.
function shuffle(state: GameState): BloomPiece[] {
  const board = state.board.slice()
  for (let attempt = 0; attempt < 64; attempt++) {
    for (let i = board.length - 1; i > 0; i--) {
      const j = pick(state, i + 1)
      const temp = board[i]
      board[i] = board[j]
      board[j] = temp
    }
    if (!hasRun(board) && exchanges(board, true).length) return board
  }
  return board.map((piece, i) => ({
    ...piece,
    color: i === 2 ? 0 : (i % SIZE + Math.floor(i / SIZE) * 4) % COLORS,
  }))
}

export function createGame(level: BloomLevel): GameState {
  const state: GameState = {
    board: [], seed: level.seed >>> 0, moves: level.moves,
    flies: level.flies.slice(), ice: level.ice.slice(), left: level.collect?.count ?? 0,
    score: 0, energy: 0, turn: 0,
  }
  state.board = initialBoard(state)
  if (!exchanges(state.board, true).length) state.board = shuffle(state)
  return state
}

export function status(state: GameState): BloomStatus {
  if (!state.flies.length && !state.ice.length && state.left === 0) return "won"
  return state.moves > 0 ? "playing" : "lost"
}

/** Each adjacent pair is listed once, left to right or top to bottom. */
function legalMoves(state: GameState): BloomAction[] {
  return status(state) === "playing" ? exchanges(state.board) : []
}

function collect(level: BloomLevel, state: GameState, board: BloomPiece[], blast: Blast) {
  if (!level.collect || state.left <= 0) return 0
  let count = 0
  for (const cell of blast.cells) {
    if (board[cell].color === level.collect.color && ++count === state.left) break
  }
  return count
}

/** Consider visible information only. Looking at the refill would let a
 * hint reveal hidden future pieces. Calling this never advances the stream. */
export function hint(level: BloomLevel, state: GameState): BloomAction | null {
  let best: BloomAction | null = null
  let high = -1
  for (const action of legalMoves(state)) {
    const board = state.board.slice()
    const blast = plan(board, action)
    if (!blast) continue
    const flies = state.flies.filter(i => blast.cells.has(i)).length
    const ice = state.ice.filter(i => blast.cells.has(i)).length
    const score = (flies + ice) * 50 + collect(level, state, board, blast) * 7 +
      blast.births.size * 10 + blast.cells.size
    if (score > high) {
      high = score
      best = action
    }
  }
  return best
}

function gravity(state: GameState, blast: Blast) {
  const next = new Array<BloomPiece>(CELL_COUNT)
  for (let x = 0; x < SIZE; x++) {
    let dst = CELL_COUNT - SIZE + x
    for (let src = dst; src >= 0; src -= SIZE) {
      const born = blast.births.get(src)
      if (!born && blast.cells.has(src)) continue
      next[dst] = born ?? state.board[src]
      dst -= SIZE
    }
    for (; dst >= 0; dst -= SIZE) {
      next[dst] = { color: pick(state, COLORS), special: "none" }
    }
  }
  return next
}

function clearWave(level: BloomLevel, state: GameState, blast: Blast, depth: number, powered: boolean): BloomWave {
  const cleared = Array.from(blast.cells)
  const released = state.flies.filter(i => blast.cells.has(i))
  const thawed = state.ice.filter(i => blast.cells.has(i))
  const points = cleared.length * 10 * Math.min(depth, 5) + released.length * 60 + thawed.length * 30
  const after: GameState = {
    ...state,
    score: state.score + points,
    flies: state.flies.filter(i => !blast.cells.has(i)),
    ice: state.ice.filter(i => !blast.cells.has(i)),
    left: state.left - collect(level, state, state.board, blast),
    energy: powered ? 0 : Math.min(CHARGE, state.energy + cleared.length),
  }
  after.board = gravity(after, blast)
  return { board: state.board, cleared, released, thawed, after }
}

/** Resolve one complete action independently of rendering. Persist turn.state
 * immediately. Wave snapshots are for animation and may safely be skipped. */
export function play(level: BloomLevel, state: GameState, action: BloomAction): BloomTurn | null {
  if (status(state) !== "playing" || !action || (action.type !== "swap" && action.type !== "power")) return null
  const powered = action.type === "power"
  if (powered && state.energy < CHARGE) return null

  let current: GameState = {
    ...state,
    board: state.board.slice(),
    moves: state.moves - (powered ? 0 : 1),
    turn: state.turn + 1,
  }
  let blast = plan(current.board, action)
  if (!blast) return null

  const waves: BloomWave[] = []
  while (blast && waves.length < MAX_WAVES) {
    const wave = clearWave(level, current, blast, waves.length + 1, powered && !waves.length)
    waves.push(wave)
    current = wave.after
    blast = plan(current.board)
  }
  const outcome = status(current)
  const shuffled = !!blast || (outcome === "playing" && !exchanges(current.board, true).length)
  if (shuffled) current.board = shuffle(current)
  if (outcome === "won") current.score += current.moves * 100
  return { state: current, waves, shuffled }
}
