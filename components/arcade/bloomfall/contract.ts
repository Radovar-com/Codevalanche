/** Pure game API. All positions are zero-based, row major on a 7 × 7 grid. */
export const SIZE = 7
export const CELL_COUNT = SIZE * SIZE
export const CHARGE = 24
export type Special = "none" | "row" | "column" | "nova" | "prism"
export type BloomPiece = { color: number; special: Special }
export type BloomLevel = {
  id: number
  name: string
  seed: number
  moves: number
  flies: number[]
  ice: number[]
  collect: { color: number; count: number } | null
  par: number
}
export type GameState = {
  board: BloomPiece[]
  seed: number
  moves: number
  flies: number[]
  ice: number[]
  left: number
  score: number
  energy: number
  turn: number
}
export type BloomAction = { type: "swap"; a: number; b: number } | { type: "power"; at: number }
export type BloomWave = {
  /** Board before clearing, after any initial swap. */
  board: BloomPiece[]
  cleared: number[]
  released: number[]
  thawed: number[]
  /** State at the end of this wave, after gravity. */
  after: GameState
}
export type BloomTurn = { state: GameState; waves: BloomWave[]; shuffled: boolean }
export type BloomStatus = "playing" | "won" | "lost"
