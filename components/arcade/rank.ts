import type { ArcadeTitleId } from "./api.ts"

export type ArcadeAttempt = {
  gameId: ArcadeTitleId
  /** Unique id per result. Reusing the id must never create a second result. */
  attemptId: string
  score: number
  level: number
  won: boolean
  mode: "campaign" | "daily"
  challenge?: string
  replay?: string
}
export type ArcadeRank = { rank: number; alias: string; score: number; level: number; mine: boolean }
export type ArcadeRanks = { rows: ArcadeRank[]; me: ArcadeRank | null }
export type ArcadeLadder = {
  list(gameId: ArcadeTitleId): Promise<ArcadeRanks>
  submit(result: ArcadeAttempt): Promise<void>
  /** Remove the authenticated player's scores from the public board. */
  withdraw(): Promise<void>
}
