/**
 * Codevalanche Companion — the play record.
 *
 * WHY SCORES ARE PER PET. Beating Crownling at tic-tac-toe eleven times running
 * and then switching to Boulder should not hand Boulder the streak; the streak
 * is a fact about a relationship, and pets are different creatures. So every
 * record is keyed by (petId, gameId), and switching pets in Settings leaves both
 * records intact and untouched.
 *
 * WHY THE LIST IS BOUNDED AND NORMALIZED HARD. These rows live in the same
 * settings file as the user's providers. A malformed or unbounded array here
 * must never be able to cost somebody their configuration, so normalization
 * drops anything it cannot read, clamps every number, and caps the list length.
 * The worst a corrupt play record can do is reset the play record.
 */

export const COMPANION_GAME_IDS = ["tictactoe", "rps", "memory", "bug", "tiles"] as const
export type CompanionGameId = (typeof COMPANION_GAME_IDS)[number]

function isCompanionGameId(value: unknown): value is CompanionGameId {
  return typeof value === "string" && (COMPANION_GAME_IDS as readonly string[]).includes(value)
}

/** Nine pets times five games, with room to spare and a hard ceiling. */
const COMPANION_SCORES_MAX_ROWS = 64
const MAX_COUNT = 1_000_000

export type CompanionScoreRecord = {
  readonly petId: string
  readonly gameId: CompanionGameId
  readonly plays: number
  readonly wins: number
  /** Highest single-round score, for the games that have one. */
  readonly best: number
  readonly streak: number
  readonly bestStreak: number
}

export type CompanionRoundOutcome = "win" | "loss" | "draw"

function createEmptyCompanionScore(petId: string, gameId: CompanionGameId): CompanionScoreRecord {
  return { petId, gameId, plays: 0, wins: 0, best: 0, streak: 0, bestStreak: 0 }
}

function clampCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0
  return Math.min(MAX_COUNT, Math.max(0, Math.floor(value)))
}

export function normalizeCompanionScores(input: unknown): readonly CompanionScoreRecord[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const rows: CompanionScoreRecord[] = []
  for (const entry of input) {
    if (rows.length >= COMPANION_SCORES_MAX_ROWS) break
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const raw = entry as Record<string, unknown>
    const petId = typeof raw.petId === "string" ? raw.petId.trim().slice(0, 64) : ""
    if (!petId || !isCompanionGameId(raw.gameId)) continue
    // The separator stays an ESCAPE, never a literal NUL byte: a raw NUL makes git
    // classify this file as binary, which kills diff, review and three-way merge.
    const key = `${petId}\u0000${raw.gameId}`
    if (seen.has(key)) continue
    seen.add(key)
    const plays = clampCount(raw.plays)
    const wins = Math.min(plays, clampCount(raw.wins))
    const streak = Math.min(wins, clampCount(raw.streak))
    rows.push({
      petId,
      gameId: raw.gameId,
      plays,
      wins,
      best: clampCount(raw.best),
      streak,
      bestStreak: Math.max(streak, Math.min(wins, clampCount(raw.bestStreak))),
    })
  }
  return rows
}

export function readCompanionScore(
  scores: readonly CompanionScoreRecord[],
  petId: string,
  gameId: CompanionGameId,
): CompanionScoreRecord {
  return (
    scores.find((row) => row.petId === petId && row.gameId === gameId)
    ?? createEmptyCompanionScore(petId, gameId)
  )
}

/**
 * Records one finished round.
 *
 * A draw counts as a play and keeps the streak: losing a streak to a drawn
 * tic-tac-toe (which is the CORRECT result against a good opponent) would
 * punish the user for playing well.
 */
export function recordCompanionRound(input: {
  readonly scores: readonly CompanionScoreRecord[]
  readonly petId: string
  readonly gameId: CompanionGameId
  readonly outcome: CompanionRoundOutcome
  /** Single-round score for games that have one (memory, bug, tiles). */
  readonly score?: number
}): readonly CompanionScoreRecord[] {
  const current = readCompanionScore(input.scores, input.petId, input.gameId)
  const wins = current.wins + (input.outcome === "win" ? 1 : 0)
  const streak =
    input.outcome === "win" ? current.streak + 1 : input.outcome === "loss" ? 0 : current.streak
  const updated: CompanionScoreRecord = {
    petId: input.petId,
    gameId: input.gameId,
    plays: Math.min(MAX_COUNT, current.plays + 1),
    wins: Math.min(MAX_COUNT, wins),
    best: Math.max(current.best, clampCount(input.score)),
    streak: Math.min(MAX_COUNT, streak),
    bestStreak: Math.max(current.bestStreak, streak),
  }
  const without = input.scores.filter((row) => !(row.petId === input.petId && row.gameId === input.gameId))
  return normalizeCompanionScores([updated, ...without])
}

/** Clears the record for one pet, or for everybody when `petId` is omitted. */
export function clearCompanionScores(
  scores: readonly CompanionScoreRecord[],
  petId?: string,
): readonly CompanionScoreRecord[] {
  if (!petId) return []
  return scores.filter((row) => row.petId !== petId)
}

export function summarizeCompanionScores(
  scores: readonly CompanionScoreRecord[],
  petId: string,
): { readonly plays: number; readonly wins: number; readonly bestStreak: number } {
  return scores
    .filter((row) => row.petId === petId)
    .reduce(
      (total, row) => ({
        plays: total.plays + row.plays,
        wins: total.wins + row.wins,
        bestStreak: Math.max(total.bestStreak, row.bestStreak),
      }),
      { plays: 0, wins: 0, bestStreak: 0 },
    )
}
