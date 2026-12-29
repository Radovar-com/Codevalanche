// The two travellers share one command. Only horizontal movement is reflected.
export type PolesDirection = 0 | 1 | 2 | 3
export const directions: PolesDirection[] = [0, 1, 2, 3]
type PolesPosition = { sun: number; moon: number; stars: number }

export function board(rows: string) {
  const tiles = rows.replaceAll(" ", "")
  const indices = (symbol: string) => Array.from(tiles, (c, i) => c === symbol ? i : -1).filter(i => i >= 0)
  return {
    tiles,
    start: { sun: tiles.indexOf("s"), moon: tiles.indexOf("m"), stars: 0 },
    sunGate: tiles.indexOf("S"), moonGate: tiles.indexOf("M"),
    stars: indices("*"), portals: indices("o")
  }
}
type PolesBoard = ReturnType<typeof board>
export const lit = (b: PolesBoard, p: PolesPosition) => p.stars === (1 << b.stars.length) - 1
export const won = (b: PolesBoard, p: PolesPosition) => lit(b, p) && p.sun === b.sunGate && p.moon === b.moonGate

export function step(b: PolesBoard, p: PolesPosition, d: PolesDirection): PolesPosition {
  if (won(b, p)) return p
  const dx = [-1, 1, 0, 0][d], dy = [0, 0, -6, 6][d]
  function advance(from: number, x: number) {
    const dst = from + x + dy
    if (from % 6 + x < 0 || from % 6 + x >= 6 || dst < 0 || dst >= 30 ||
        b.tiles[dst] === "#" || (b.tiles[dst] === "|" && !lit(b, p))) return from
    if (b.tiles[dst] === "o") return b.portals[dst === b.portals[0] ? 1 : 0]
    return dst
  }
  const sun = advance(p.sun, dx), moon = advance(p.moon, -dx)
  if (sun === moon || (sun === p.sun && moon === p.moon)) return p
  let stars = p.stars
  b.stars.forEach((at, i) => {
    if (sun === at || moon === at) stars |= 1 << i
  })
  return { sun, moon, stars }
}

// Breadth first, at most 30 × 30 × 4 states. A dead end is a cue to undo.
export function solve(b: PolesBoard, start = b.start): string | null {
  const key = (p: PolesPosition) => (p.stars * 30 + p.sun) * 30 + p.moon
  const queue = [{ p: start, path: "" }]
  const seen = new Set([key(start)])
  for (const { p, path } of queue) {
    if (won(b, p)) return path
    for (const d of directions) {
      const next = step(b, p, d)
      if (seen.has(key(next))) continue
      seen.add(key(next))
      queue.push({ p: next, path: path + d })
    }
  }
  return null
}
