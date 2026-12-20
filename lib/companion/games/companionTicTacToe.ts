/**
 * Companion mini game — tic-tac-toe against the pet.
 *
 * THE PET MUST BE BEATABLE. Perfect tic-tac-toe never loses, and a companion
 * that never loses is a companion nobody plays twice. So the pet solves the
 * position properly with minimax and then, with a declared probability, plays a
 * DIFFERENT legal move instead. The mistake rate is a parameter and the random
 * source is injected, which is the only way "beatable" can be a test rather
 * than a hope: at rate 1 the pet must never pick the minimax move, at rate 0 it
 * must never lose.
 */

export type CompanionTicTacToeMark = "x" | "o"
type CompanionTicTacToeCell = CompanionTicTacToeMark | null
export type CompanionTicTacToeBoard = readonly CompanionTicTacToeCell[]

export const COMPANION_TIC_TAC_TOE_HUMAN: CompanionTicTacToeMark = "x"
export const COMPANION_TIC_TAC_TOE_PET: CompanionTicTacToeMark = "o"

/** One in four. Enough that a careless human wins sometimes, not every time. */
const COMPANION_TIC_TAC_TOE_MISTAKE_RATE = 0.25

const LINES: readonly (readonly [number, number, number])[] = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
]

export function createCompanionTicTacToeBoard(): CompanionTicTacToeBoard {
  return Array.from({ length: 9 }, () => null)
}

export type CompanionTicTacToeOutcome =
  | { readonly kind: "playing" }
  | { readonly kind: "won"; readonly mark: CompanionTicTacToeMark; readonly line: readonly [number, number, number] }
  | { readonly kind: "draw" }

export function readCompanionTicTacToeOutcome(board: CompanionTicTacToeBoard): CompanionTicTacToeOutcome {
  for (const line of LINES) {
    const [a, b, c] = line
    const mark = board[a]
    if (mark && board[b] === mark && board[c] === mark) return { kind: "won", mark, line }
  }
  return board.some((cell) => cell === null) ? { kind: "playing" } : { kind: "draw" }
}

export function listCompanionTicTacToeMoves(board: CompanionTicTacToeBoard): readonly number[] {
  const moves: number[] = []
  board.forEach((cell, index) => {
    if (cell === null) moves.push(index)
  })
  return moves
}

export function applyCompanionTicTacToeMove(
  board: CompanionTicTacToeBoard,
  index: number,
  mark: CompanionTicTacToeMark,
): CompanionTicTacToeBoard {
  if (index < 0 || index >= board.length || board[index] !== null) return board
  const next = [...board]
  next[index] = mark
  return next
}

function other(mark: CompanionTicTacToeMark): CompanionTicTacToeMark {
  return mark === "x" ? "o" : "x"
}

/**
 * Score for `mark`: +10 minus depth for a win, depth minus 10 for a loss, 0 for
 * a draw. Subtracting the depth is what makes the pet take the win it can take
 * NOW rather than an equally winning line three plies away — the difference
 * between a solver and something that looks like it is playing.
 */
function minimax(
  board: CompanionTicTacToeBoard,
  turn: CompanionTicTacToeMark,
  mark: CompanionTicTacToeMark,
  depth: number,
): number {
  const outcome = readCompanionTicTacToeOutcome(board)
  if (outcome.kind === "won") return outcome.mark === mark ? 10 - depth : depth - 10
  if (outcome.kind === "draw") return 0

  const scores = listCompanionTicTacToeMoves(board).map((move) =>
    minimax(applyCompanionTicTacToeMove(board, move, turn), other(turn), mark, depth + 1),
  )
  return turn === mark ? Math.max(...scores) : Math.min(...scores)
}

/** The move a perfect player would make. Deterministic: lowest index wins ties. */
export function solveCompanionTicTacToeMove(
  board: CompanionTicTacToeBoard,
  mark: CompanionTicTacToeMark,
): number | null {
  const moves = listCompanionTicTacToeMoves(board)
  if (moves.length === 0) return null
  let best = moves[0]
  let bestScore = -Infinity
  for (const move of moves) {
    const score = minimax(applyCompanionTicTacToeMove(board, move, mark), other(mark), mark, 1)
    if (score > bestScore) {
      bestScore = score
      best = move
    }
  }
  return best
}

/**
 * The move the PET makes: the solved move, unless the dice say to blunder, in
 * which case any other legal move (never the best one).
 *
 * `random` is injected so a test can pin both branches exactly.
 */
export function chooseCompanionTicTacToeMove(input: {
  readonly board: CompanionTicTacToeBoard
  readonly mark?: CompanionTicTacToeMark
  readonly mistakeRate?: number
  readonly random?: () => number
}): number | null {
  const mark = input.mark ?? COMPANION_TIC_TAC_TOE_PET
  const random = input.random ?? Math.random
  const mistakeRate = Math.min(1, Math.max(0, input.mistakeRate ?? COMPANION_TIC_TAC_TOE_MISTAKE_RATE))
  const moves = listCompanionTicTacToeMoves(input.board)
  if (moves.length === 0) return null

  const best = solveCompanionTicTacToeMove(input.board, mark)
  if (best === null) return null
  const alternatives = moves.filter((move) => move !== best)
  if (alternatives.length === 0) return best
  if (random() >= mistakeRate) return best
  const pick = Math.floor(random() * alternatives.length)
  return alternatives[Math.min(alternatives.length - 1, Math.max(0, pick))]
}
