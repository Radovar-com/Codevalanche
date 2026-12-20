/**
 * Companion mini game — memory pairs.
 *
 * ALL THE HARD PARTS ARE IN THE REDUCER, ON PURPOSE. Memory looks trivial until
 * the third click: the two mismatched cards have to stay face up long enough to
 * be read, and every click during that window has to be ignored, or a fast
 * player flips a third card and the board turns into nonsense. So the state
 * machine has an explicit `resolving` phase, clicks during it are refused, and
 * `settleCompanionMemory` is the only way out of it. The component owns a
 * timer; it does not own a rule.
 */

export const COMPANION_MEMORY_PAIR_COUNT = 6
/** How long a mismatched pair stays visible. */
export const COMPANION_MEMORY_REVEAL_MS = 800

type CompanionMemoryCard = {
  readonly id: number
  /** Index into the companion's symbol set; two cards share each value. */
  readonly value: number
  readonly matched: boolean
}

export type CompanionMemoryState = {
  readonly cards: readonly CompanionMemoryCard[]
  /** Face-up, unmatched card ids. At most two. */
  readonly faceUp: readonly number[]
  readonly moves: number
  readonly matches: number
  /** True while a mismatched pair is being shown; every flip is refused. */
  readonly resolving: boolean
}

/**
 * A shuffled deck. `random` is injected so a test gets the same deck twice and
 * the shuffle itself is checkable (a "shuffle" that returns the input order is
 * the classic silent bug here).
 */
export function createCompanionMemoryState(input: {
  readonly pairs?: number
  readonly random?: () => number
} = {}): CompanionMemoryState {
  const pairs = Math.max(2, Math.min(12, Math.floor(input.pairs ?? COMPANION_MEMORY_PAIR_COUNT)))
  const random = input.random ?? Math.random
  const values: number[] = []
  for (let value = 0; value < pairs; value += 1) values.push(value, value)
  // Fisher-Yates, downward, so every permutation is reachable.
  for (let i = values.length - 1; i > 0; i -= 1) {
    const j = Math.min(i, Math.max(0, Math.floor(random() * (i + 1))))
    const swap = values[i]
    values[i] = values[j]
    values[j] = swap
  }
  return {
    cards: values.map((value, id) => ({ id, value, matched: false })),
    faceUp: [],
    moves: 0,
    matches: 0,
    resolving: false,
  }
}

export function isCompanionMemoryCardVisible(state: CompanionMemoryState, id: number): boolean {
  const card = state.cards[id]
  if (!card) return false
  return card.matched || state.faceUp.includes(id)
}

export function isCompanionMemoryComplete(state: CompanionMemoryState): boolean {
  return state.cards.every((card) => card.matched)
}

/**
 * Flip one card. Refused (state returned unchanged) when the board is resolving,
 * the id is unknown, the card is already matched, or it is already face up.
 */
export function flipCompanionMemoryCard(
  state: CompanionMemoryState,
  id: number,
): CompanionMemoryState {
  if (state.resolving) return state
  const card = state.cards[id]
  if (!card || card.matched || state.faceUp.includes(id)) return state
  if (state.faceUp.length >= 2) return state

  const faceUp = [...state.faceUp, id]
  if (faceUp.length < 2) return { ...state, faceUp }

  const [firstId, secondId] = faceUp
  const first = state.cards[firstId]
  const second = state.cards[secondId]
  const moves = state.moves + 1
  if (first && second && first.value === second.value) {
    return {
      ...state,
      cards: state.cards.map((entry) =>
        entry.id === firstId || entry.id === secondId ? { ...entry, matched: true } : entry,
      ),
      faceUp: [],
      moves,
      matches: state.matches + 1,
      resolving: false,
    }
  }
  return { ...state, faceUp, moves, resolving: true }
}

/** Turn the mismatched pair back over. The only exit from `resolving`. */
export function settleCompanionMemory(state: CompanionMemoryState): CompanionMemoryState {
  if (!state.resolving) return state
  return { ...state, faceUp: [], resolving: false }
}

/**
 * Score for a finished board: fewer moves is better, and the floor is the
 * number of pairs (a perfect memory needs one move per pair).
 */
export function scoreCompanionMemory(state: CompanionMemoryState): number {
  if (!isCompanionMemoryComplete(state)) return 0
  const pairs = state.cards.length / 2
  return Math.max(1, Math.round((pairs / Math.max(pairs, state.moves)) * 100))
}
