export type PostLane = 0 | 1 | 2
export type Tile = "mail" | "gold" | "storm" | "boost"
type SkyRow = [Tile, Tile, Tile]
export type PostFlight = {
  lane: PostLane
  boost: number
  streak: number
  delivered: number
  score: number
  moves: PostLane[]
}
export const levels = 12
export const lanes = [0, 1, 2] as const
export type PostSky = { level: number; rows: SkyRow[]; goal: number; perfect: number }

function launch(level: number): PostFlight {
  return { lane: 1, boost: level < 5 ? 2 : 1, streak: 0, delivered: 0, score: 0, moves: [] }
}

export function finished(sky: PostSky, flight: PostFlight) {
  return flight.delivered === sky.goal || flight.moves.length === sky.rows.length
}

export function fly(sky: PostSky, flight: PostFlight, lane: PostLane): PostFlight | null {
  if (finished(sky, flight)) return null
  const jump = Math.abs(flight.lane - lane) === 2 ? 1 : 0
  if (flight.boost < jump) return null
  const tile = sky.rows[flight.moves.length]![lane]
  const delivered = tile === "mail" || tile === "gold"
  const streak = delivered ? Math.min(flight.streak + 1, 5) : 0
  const score = flight.score + (delivered ? 100 + (streak - 1) * 15 + (tile === "gold" ? 65 : 0) : 0)
  return {
    moves: [...flight.moves, lane], lane, streak, score,
    delivered: flight.delivered + Number(delivered),
    boost: Math.min(2, flight.boost - jump + Number(tile === "boost")),
  }
}

// Only the best-scoring prefix for an identical position can improve the record.
function optimum(sky: PostSky) {
  let best = 0
  let frontier = [launch(sky.level)]
  for (const _ of sky.rows) {
    const next = new Map<number, PostFlight>()
    for (const flight of frontier) {
      for (const lane of lanes) {
        const f = fly(sky, flight, lane)
        if (!f) continue
        if (f.delivered === sky.goal) {
          best = Math.max(best, f.score)
          continue
        }
        const key = ((f.delivered * 6 + f.streak) * 3 + lane) * 3 + f.boost
        if ((next.get(key)?.score ?? -1) < f.score) next.set(key, f)
      }
    }
    frontier = Array.from(next.values())
  }
  return best
}

export function makeSky(level: number): PostSky {
  const goal = 9 + Math.floor((level - 1) * 0.4)
  let seed = 7463 + level * 173
  function draw(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 4294967296 * n)
  }
  function row(turn: number): SkyRow {
    if (turn === 0 && level === 1) return ["mail", "storm", "gold"]
    const r: SkyRow = ["storm", "storm", "storm"]
    const target = draw(3)
    const other = (target + 1 + draw(2)) % 3
    r[target] = draw(4) === 0 ? "gold" : "mail"
    if (turn % 3 === 1 || draw(5) === 0) {
      r[other] = "boost"
    } else if (turn % 3 === 0) {
      r[other] = r[target] === "gold" ? "mail" : "gold"
    }
    return r
  }
  const sky: PostSky = { level, goal, rows: Array.from({ length: 14 }, (_, i) => row(i)), perfect: 0 }
  // Repair a difficult crosswind by opening a central path, one row at a time.
  sky.perfect = optimum(sky)
  for (const r of sky.rows) {
    if (sky.perfect) break
    if (r[1] !== "storm") continue
    r[1] = "mail"
    sky.perfect = optimum(sky)
  }
  return sky
}

export function replay(sky: PostSky, moves: unknown): PostFlight | null {
  if (!Array.isArray(moves) || moves.length > sky.rows.length) return null
  let flight = launch(sky.level)
  for (const lane of moves) {
    if (lane !== 0 && lane !== 1 && lane !== 2) return null
    const next = fly(sky, flight, lane)
    if (!next) return null
    flight = next
  }
  return flight
}
