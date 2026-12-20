/**
 * Companion mini game — rock, paper, scissors.
 *
 * THE PET IS NOT A COIN. A uniformly random opponent is exactly as interesting
 * as flipping a coin at yourself, so this pet does what people actually do: it
 * remembers the last few of YOUR throws and, most of the time, plays the thing
 * that beats your favourite. `readingRate` is how often it bothers; the rest of
 * the time it throws at random, which is what keeps it beatable and keeps the
 * counter-strategy ("just alternate") from being a guaranteed win.
 *
 * Every source of chance is injected, so both branches are pinned by tests
 * rather than sampled.
 */

export const COMPANION_RPS_THROWS = ["rock", "paper", "scissors"] as const
export type CompanionRpsThrow = (typeof COMPANION_RPS_THROWS)[number]

export type CompanionRpsResult = "win" | "lose" | "draw"

/** How many of the player's recent throws the pet keeps in mind. */
const COMPANION_RPS_MEMORY = 6
/** How often the pet plays the counter instead of throwing at random. */
const COMPANION_RPS_READING_RATE = 0.6

const BEATS: Readonly<Record<CompanionRpsThrow, CompanionRpsThrow>> = {
  rock: "scissors",
  paper: "rock",
  scissors: "paper",
}

const BEATEN_BY: Readonly<Record<CompanionRpsThrow, CompanionRpsThrow>> = {
  rock: "paper",
  paper: "scissors",
  scissors: "rock",
}

/** From the player's point of view. */
export function judgeCompanionRps(
  player: CompanionRpsThrow,
  pet: CompanionRpsThrow,
): CompanionRpsResult {
  if (player === pet) return "draw"
  return BEATS[player] === pet ? "win" : "lose"
}

export type CompanionRpsState = {
  readonly history: readonly CompanionRpsThrow[]
  readonly wins: number
  readonly losses: number
  readonly draws: number
  readonly streak: number
}

export function createCompanionRpsState(): CompanionRpsState {
  return { history: [], wins: 0, losses: 0, draws: 0, streak: 0 }
}

/**
 * The player's most frequent recent throw, or null when the record is empty or
 * genuinely tied. A tie is NOT broken arbitrarily: guessing on a coin flip is
 * how a "reading" opponent ends up feeling like a random one with extra steps.
 */
export function readCompanionRpsFavourite(
  history: readonly CompanionRpsThrow[],
): CompanionRpsThrow | null {
  const recent = history.slice(-COMPANION_RPS_MEMORY)
  if (recent.length === 0) return null
  const counts = new Map<CompanionRpsThrow, number>()
  for (const item of recent) counts.set(item, (counts.get(item) ?? 0) + 1)
  let best: CompanionRpsThrow | null = null
  let bestCount = 0
  let tied = false
  for (const throwName of COMPANION_RPS_THROWS) {
    const count = counts.get(throwName) ?? 0
    if (count > bestCount) {
      best = throwName
      bestCount = count
      tied = false
    } else if (count === bestCount && count > 0) {
      tied = true
    }
  }
  return tied ? null : best
}

export function chooseCompanionRpsThrow(input: {
  readonly history: readonly CompanionRpsThrow[]
  readonly readingRate?: number | undefined
  readonly random?: (() => number) | undefined
}): CompanionRpsThrow {
  const random = input.random ?? Math.random
  const readingRate = Math.min(1, Math.max(0, input.readingRate ?? COMPANION_RPS_READING_RATE))
  const favourite = readCompanionRpsFavourite(input.history)
  if (favourite && random() < readingRate) return BEATEN_BY[favourite]
  const index = Math.floor(random() * COMPANION_RPS_THROWS.length)
  return COMPANION_RPS_THROWS[Math.min(COMPANION_RPS_THROWS.length - 1, Math.max(0, index))]
}

export type CompanionRpsRound = {
  readonly state: CompanionRpsState
  readonly player: CompanionRpsThrow
  readonly pet: CompanionRpsThrow
  readonly result: CompanionRpsResult
}

export function playCompanionRpsRound(input: {
  readonly state: CompanionRpsState
  readonly player: CompanionRpsThrow
  readonly readingRate?: number | undefined
  readonly random?: (() => number) | undefined
}): CompanionRpsRound {
  const pet = chooseCompanionRpsThrow({
    history: input.state.history,
    readingRate: input.readingRate,
    random: input.random,
  })
  const result = judgeCompanionRps(input.player, pet)
  return {
    player: input.player,
    pet,
    result,
    state: {
      history: [...input.state.history, input.player].slice(-COMPANION_RPS_MEMORY * 2),
      wins: input.state.wins + (result === "win" ? 1 : 0),
      losses: input.state.losses + (result === "lose" ? 1 : 0),
      draws: input.state.draws + (result === "draw" ? 1 : 0),
      // A draw does not break a streak; only a loss does. Losing the streak to
      // a tie is the kind of unfairness that makes people stop playing.
      streak: result === "win" ? input.state.streak + 1 : result === "lose" ? 0 : input.state.streak,
    },
  }
}
