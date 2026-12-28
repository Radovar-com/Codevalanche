import { CELL_COUNT, SIZE } from "./contract.ts"
import type { BloomAction, BloomPiece, Special } from "./contract.ts"

type Swap = Extract<BloomAction, { type: "swap" }>
export type Blast = { cells: Set<number>; births: Map<number, BloomPiece> }
type BloomRun = { cells: number[]; axis: "row" | "column" }

function inBoard(cell: number) {
  return Number.isInteger(cell) && cell >= 0 && cell < CELL_COUNT
}

function row(cell: number) {
  return Math.floor(cell / SIZE)
}

function col(cell: number) {
  return cell % SIZE
}

function adjacent(a: number, b: number) {
  return inBoard(a) && inBoard(b) && Math.abs(row(a) - row(b)) + Math.abs(col(a) - col(b)) === 1
}

function linked(a: BloomPiece, b: BloomPiece) {
  return a.special === "prism" || b.special === "prism" ||
    (a.special !== "none" && b.special !== "none")
}

function swap(board: BloomPiece[], a: number, b: number) {
  const piece = board[a]
  board[a] = board[b]
  board[b] = piece
}

// Stable boards have no runs before a swap. Only lines through the two
// moved pieces can turn a regular exchange into a legal one.
function aligned(board: BloomPiece[], index: number) {
  const color = board[index].color
  for (const step of [1, SIZE]) {
    const pos = step === 1 ? col(index) : row(index)
    let n = 1
    if (pos > 0 && board[index - step].color === color) {
      n++
      if (pos > 1 && board[index - 2 * step].color === color) return true
    }
    if (pos < SIZE - 1 && board[index + step].color === color) {
      if (n === 2 || (pos < SIZE - 2 && board[index + 2 * step].color === color)) return true
    }
  }
  return false
}

export function exchanges(source: BloomPiece[], firstOnly = false) {
  const board = source.slice()
  const result: Swap[] = []
  for (let a = 0; a < CELL_COUNT; a++) {
    for (const b of [a + 1, a + SIZE]) {
      if (!adjacent(a, b)) continue
      if (!linked(board[a], board[b])) {
        if (board[a].color === board[b].color) continue
        swap(board, a, b)
        const valid = aligned(board, a) || aligned(board, b)
        swap(board, a, b)
        if (!valid) continue
      }
      result.push({ type: "swap", a, b })
      if (firstOnly) return result
    }
  }
  return result
}

function scan(board: BloomPiece[]) {
  const runs: BloomRun[] = []
  for (const step of [1, SIZE]) {
    for (let line = 0; line < SIZE; line++) {
      const start = step === 1 ? line * SIZE : line
      let first = 0
      for (let end = 1; end <= SIZE; end++) {
        if (end < SIZE && board[start + end * step].color === board[start + first * step].color) continue
        if (end - first >= 3) {
          const cells = []
          for (let n = first; n < end; n++) cells.push(start + n * step)
          runs.push({ cells, axis: step === 1 ? "row" : "column" })
        }
        first = end
      }
    }
  }
  return runs
}

// A connected shape produces one special. Separate simultaneous matches
// each produce their own. A line of five takes precedence at intersections.
function matchPlan(board: BloomPiece[], moved?: Swap): Blast {
  const runs = scan(board)
  const cells = new Set<number>()
  const births = new Map<number, BloomPiece>()
  while (runs.length) {
    const shape = [runs.pop()!]
    const touched = new Set(shape[0].cells)
    let crossing: number | undefined
    for (let i = 0; i < shape.length; i++) {
      for (let j = runs.length - 1; j >= 0; j--) {
        const joint = runs[j].cells.find(cell => shape[i].cells.includes(cell))
        if (joint === undefined) continue
        crossing ??= joint
        runs[j].cells.forEach(cell => touched.add(cell))
        shape.push(runs.splice(j, 1)[0])
      }
    }
    touched.forEach(cell => cells.add(cell))
    const longest = shape.reduce((a, b) => a.cells.length >= b.cells.length ? a : b)
    const line = longest.cells
    const special = line.length >= 5 ? "prism" : crossing !== undefined ? "nova" :
      line.length >= 4 ? longest.axis : "none"
    if (special === "none") continue
    const destination = moved && [moved.b, moved.a].find(cell => line.includes(cell))
    const at = special === "nova" ? crossing! : destination ?? line[Math.floor(line.length / 2)]
    births.set(at, { color: board[at].color, special })
  }
  return { cells, births }
}

function area(hit: Set<number>, at: number, xRadius: number, yRadius: number) {
  for (let y = Math.max(0, row(at) - yRadius); y <= Math.min(SIZE - 1, row(at) + yRadius); y++) {
    for (let x = Math.max(0, col(at) - xRadius); x <= Math.min(SIZE - 1, col(at) + xRadius); x++) {
      hit.add(y * SIZE + x)
    }
  }
}

function cross(hit: Set<number>, at: number, width: number) {
  area(hit, at, SIZE, width)
  area(hit, at, width, SIZE)
}

function activate(board: BloomPiece[], hit: Set<number>, at: number, kind: Special, boost = false) {
  switch (kind) {
    case "row": area(hit, at, SIZE, boost ? 1 : 0); break
    case "column": area(hit, at, boost ? 1 : 0, SIZE); break
    case "nova": area(hit, at, boost ? 2 : 1, boost ? 2 : 1); break
    case "prism":
      board.forEach((v, i) => { if (v.color === board[at].color) hit.add(i) })
      if (boost) cross(hit, at, 0)
      break
    case "none":
      if (boost) cross(hit, at, 0)
      break
  }
}

function pair(board: BloomPiece[], hit: Set<number>, a: number, b: number) {
  const first = board[a].special
  const second = board[b].special
  hit.add(a)
  hit.add(b)
  if (first === "prism" || second === "prism") {
    const partner = board[first === "prism" ? b : a]
    board.forEach((piece, i) => {
      if (partner.special === "prism") hit.add(i)
      else if (partner.color === piece.color) {
        hit.add(i)
        activate(board, hit, i, partner.special)
      }
    })
  } else if (first === "nova" && second === "nova") area(hit, b, 2, 2)
  else cross(hit, b, first === "nova" || second === "nova" ? 1 : 0)
}

// The board belongs to the current transaction. An invalid action is
// discarded with that private board. Wildcards are never inserted on failure.
export function plan(board: BloomPiece[], action?: BloomAction): Blast | null {
  let blast: Blast
  let usedA = -1
  let usedB = -1
  if (action?.type === "power") {
    if (!inBoard(action.at)) return null
    usedA = action.at
    blast = { cells: new Set(), births: new Map() }
    activate(board, blast.cells, action.at, board[action.at].special, true)
  } else if (action?.type === "swap") {
    const { a, b } = action
    if (!adjacent(a, b)) return null
    const combo = linked(board[a], board[b])
    if (!combo && board[a].color === board[b].color) return null
    swap(board, a, b)
    if (!combo && !aligned(board, a) && !aligned(board, b)) return null
    blast = matchPlan(board, action)
    if (combo) {
      usedA = a
      usedB = b
      pair(board, blast.cells, a, b)
    }
  } else {
    blast = matchPlan(board)
    if (!blast.cells.size) return null
  }

  // Set iteration includes newly reached pieces. A beam can light another
  // special, but each position is visited exactly once in a wave.
  for (const i of blast.cells) {
    if (i !== usedA && i !== usedB) activate(board, blast.cells, i, board[i].special)
  }
  return blast
}

export function hasRun(board: BloomPiece[]) {
  return scan(board).length !== 0
}
