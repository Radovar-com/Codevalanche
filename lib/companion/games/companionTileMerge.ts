/**
 * Companion mini game — tile merge (a 2048 in four columns).
 *
 * THE RULE EVERY HOME-GROWN 2048 GETS WRONG. A tile that was just created by a
 * merge may not merge again in the SAME move: without that, a row of four 2s
 * collapses to a single 8 instead of two 4s, and the game becomes trivially
 * winnable. The single-pass `slideLine` below carries a `merged` flag for
 * exactly that, and the test pins the four-twos case because it is the one that
 * tells the two implementations apart.
 *
 * THE SECOND RULE. A move that changes nothing must not spawn a tile — pressing
 * left against a wall would otherwise fill the board for free. `applyMove`
 * returns `moved: false` and the caller spawns nothing.
 */

const COMPANION_TILE_SIZE = 4
/** Reaching this is a win; the board keeps going afterwards. */
const COMPANION_TILE_TARGET = 256

export type CompanionTileBoard = readonly number[]
export type CompanionTileDirection = "left" | "right" | "up" | "down"

export type CompanionTileState = {
  readonly board: CompanionTileBoard
  readonly score: number
  readonly won: boolean
  readonly over: boolean
}

function emptyBoard(): number[] {
  return Array.from({ length: COMPANION_TILE_SIZE * COMPANION_TILE_SIZE }, () => 0)
}

/** Slides one line toward index 0 and merges. Pure; the whole game is here. */
export function slideCompanionTileLine(line: readonly number[]): {
  readonly line: readonly number[]
  readonly gained: number
} {
  const packed = line.filter((value) => value !== 0)
  const out: number[] = []
  let gained = 0
  let index = 0
  while (index < packed.length) {
    const value = packed[index]
    if (index + 1 < packed.length && packed[index + 1] === value) {
      out.push(value * 2)
      gained += value * 2
      // Skip the partner: a merged tile is finished for this move.
      index += 2
    } else {
      out.push(value)
      index += 1
    }
  }
  while (out.length < line.length) out.push(0)
  return { line: out, gained }
}

function readLine(board: CompanionTileBoard, direction: CompanionTileDirection, index: number): number[] {
  const n = COMPANION_TILE_SIZE
  const line: number[] = []
  for (let step = 0; step < n; step += 1) {
    if (direction === "left") line.push(board[index * n + step])
    else if (direction === "right") line.push(board[index * n + (n - 1 - step)])
    else if (direction === "up") line.push(board[step * n + index])
    else line.push(board[(n - 1 - step) * n + index])
  }
  return line
}

function writeLine(
  target: number[],
  direction: CompanionTileDirection,
  index: number,
  line: readonly number[],
): void {
  const n = COMPANION_TILE_SIZE
  for (let step = 0; step < n; step += 1) {
    if (direction === "left") target[index * n + step] = line[step]
    else if (direction === "right") target[index * n + (n - 1 - step)] = line[step]
    else if (direction === "up") target[step * n + index] = line[step]
    else target[(n - 1 - step) * n + index] = line[step]
  }
}

function listCompanionTileEmptyCells(board: CompanionTileBoard): readonly number[] {
  const cells: number[] = []
  board.forEach((value, index) => {
    if (value === 0) cells.push(index)
  })
  return cells
}

export function spawnCompanionTile(
  board: CompanionTileBoard,
  random: () => number = Math.random,
): CompanionTileBoard {
  const empty = listCompanionTileEmptyCells(board)
  if (empty.length === 0) return board
  const pick = empty[Math.min(empty.length - 1, Math.max(0, Math.floor(random() * empty.length)))]
  const next = [...board]
  // One in ten is a 4, like the original. Enough to matter, rare enough to sting.
  next[pick] = random() < 0.1 ? 4 : 2
  return next
}

export function createCompanionTileState(random: () => number = Math.random): CompanionTileState {
  const board = spawnCompanionTile(spawnCompanionTile(emptyBoard(), random), random)
  return { board, score: 0, won: false, over: false }
}

export function canCompanionTileMove(board: CompanionTileBoard): boolean {
  if (listCompanionTileEmptyCells(board).length > 0) return true
  const n = COMPANION_TILE_SIZE
  for (let row = 0; row < n; row += 1) {
    for (let col = 0; col < n; col += 1) {
      const value = board[row * n + col]
      if (col + 1 < n && board[row * n + col + 1] === value) return true
      if (row + 1 < n && board[(row + 1) * n + col] === value) return true
    }
  }
  return false
}

export type CompanionTileMove = {
  readonly state: CompanionTileState
  readonly moved: boolean
}

export function applyCompanionTileMove(input: {
  readonly state: CompanionTileState
  readonly direction: CompanionTileDirection
  readonly random?: () => number
}): CompanionTileMove {
  const random = input.random ?? Math.random
  const next = [...input.state.board]
  let gained = 0
  for (let index = 0; index < COMPANION_TILE_SIZE; index += 1) {
    const slid = slideCompanionTileLine(readLine(input.state.board, input.direction, index))
    gained += slid.gained
    writeLine(next, input.direction, index, slid.line)
  }
  const moved = next.some((value, index) => value !== input.state.board[index])
  if (!moved) {
    return {
      moved: false,
      state: { ...input.state, over: !canCompanionTileMove(input.state.board) },
    }
  }
  const spawned = spawnCompanionTile(next, random)
  return {
    moved: true,
    state: {
      board: spawned,
      score: input.state.score + gained,
      won: input.state.won || spawned.some((value) => value >= COMPANION_TILE_TARGET),
      over: !canCompanionTileMove(spawned),
    },
  }
}
