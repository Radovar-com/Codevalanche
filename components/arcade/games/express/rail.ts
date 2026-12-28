export type RailTrack = 0 | 1
export const levels = 12
type RailStop = { cost: number; arrivals: [RailTrack[], RailTrack[]] }
export type RailLine = { level: number; stops: RailStop[]; goal: number; perfect: number }
export type Train = {
  fuel: number
  onboard: [number, number]
  delivered: number
  score: number
  moves: RailTrack[]
}

function depart(): Train {
  return { fuel: 3, onboard: [2, 1], delivered: 0, score: 0, moves: [] }
}

export function travel(stops: RailStop[], train: Train, track: RailTrack): Train | null {
  const stop = stops[train.moves.length]
  if (!stop || (track === 0 && train.fuel < stop.cost)) return null
  const fuel = track === 0 ? train.fuel - stop.cost : Math.min(3, train.fuel + 1)
  const count = train.onboard[track]
  const onboard: [number, number] = [...train.onboard]
  onboard[track] = 0
  for (const destination of stop.arrivals[track]) {
    if (onboard[0] + onboard[1] === 3) break
    onboard[destination]++
  }
  return {
    moves: [...train.moves, track], fuel, onboard, delivered: train.delivered + count,
    score: train.score + (track === 0 ? 50 : 20) + count * 30 + (count === 3 ? 40 : 0),
  }
}

// Enumerate at most 2^10 routes so both the quota and gold score are achievable.
export function makeLine(level: number): RailLine {
  let seed = 1203 + level * 751
  function draw(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 4294967296 * n)
  }
  const length = 6 + Math.floor((level - 1) * 0.4)
  const stops: RailStop[] = []
  for (let i = 0; i < length; i++) {
    function queue(): RailTrack[] {
      if (i === length - 1) return []
      const size = 1 + draw(level < 4 ? 2 : 3)
      return Array.from({ length: size }, () => draw(2) as RailTrack)
    }
    const cost = level >= 4 && (i + level) % (level < 8 ? 4 : 3) === 0 ? 2 : 1
    stops.push({ cost, arrivals: [queue(), queue()] })
  }
  if (level === 1) stops[0]!.arrivals = [[1, 1], [0]]
  let routes = [depart()]
  for (const _ of stops) {
    routes = routes.flatMap(train => [travel(stops, train, 0), travel(stops, train, 1)])
      .filter((train): train is Train => !!train)
  }
  const most = Math.max(...routes.map(train => train.delivered))
  const goal = most - (level <= 3 ? 3 : level <= 6 ? 2 : level <= 9 ? 1 : 0)
  const perfect = Math.max(...routes.filter(t => t.delivered >= goal).map(t => t.score))
  return { level, stops, goal, perfect }
}

export function replay(line: RailLine, moves: unknown): Train | null {
  if (!Array.isArray(moves) || moves.length > line.stops.length) return null
  let train = depart()
  for (const track of moves) {
    if (track !== 0 && track !== 1) return null
    const next = travel(line.stops, train, track)
    if (!next) return null
    train = next
  }
  return train
}

export function finished(line: RailLine, train: Train) {
  return line.stops.length === train.moves.length
}
