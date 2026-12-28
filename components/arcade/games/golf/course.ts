import type { ArcadePoint } from "../../point.ts"
export type Shot = { angle: number; power: number }
type Pair = [number, number]
export type Course = {
  title: [string, string]
  par: number
  wind: number
  green: Pair[]
  cup: number
  star: Pair
  sand?: Pair
  springs?: Pair[]
  rock?: Pair
}

export const courses: Course[] = [
  { title: ["La răsărit", "Sunrise"], par: 2, wind: 0, cup: 311, star: [182, 149],
    green: [[0, 237], [106, 237], [172, 202], [232, 237], [259, 237], [280, 220], [360, 220]] },
  { title: ["Terase", "Terraces"], par: 2, wind: 0, cup: 301, star: [232, 136],
    green: [[0, 248], [92, 248], [136, 215], [210, 215], [262, 179], [360, 179]], sand: [147, 195] },
  { title: ["Valea pinilor", "Pine valley"], par: 2, wind: -44, cup: 303, star: [169, 209],
    green: [[0, 185], [76, 185], [138, 248], [214, 248], [272, 210], [360, 210]], springs: [[168, 237]] },
  { title: ["Turnul", "The tower"], par: 3, wind: 22, cup: 318, star: [146, 112],
    green: [[0, 237], [234, 237], [278, 204], [360, 204]], rock: [174, 158], sand: [206, 232] },
  { title: ["Pasul de nord", "North pass"], par: 3, wind: -66, cup: 319, star: [215, 144],
    green: [[0, 239], [90, 239], [160, 174], [184, 174], [238, 232], [254, 232], [288, 213], [360, 213]], springs: [[171, 162]] },
  { title: ["Canion", "Canyon"], par: 3, wind: 48, cup: 301, star: [199, 98],
    green: [[0, 174], [75, 174], [117, 244], [225, 244], [271, 188], [360, 188]], rock: [202, 136], springs: [[139, 232]] },
  { title: ["Creasta", "The ridge"], par: 3, wind: -60, cup: 318, star: [165, 100],
    green: [[0, 247], [77, 247], [140, 202], [225, 202], [287, 155], [360, 155]], sand: [145, 219], springs: [[247, 171]] },
  { title: ["Săritura", "Springboard"], par: 3, wind: 75, cup: 310, star: [241, 97],
    green: [[0, 227], [92, 227], [140, 256], [220, 256], [277, 206], [360, 206]], springs: [[123, 233], [175, 244]], rock: [216, 145] },
  { title: ["Vârful de aur", "Gold summit"], par: 4, wind: -82, cup: 320, star: [202, 92],
    green: [[0, 241], [93, 241], [140, 192], [211, 192], [246, 223], [266, 223], [297, 165], [360, 165]], rock: [153, 138], sand: [175, 209], springs: [[255, 213]] },
]

export const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))
const radius = 6
const dt = 1 / 240
export function surface(c: Course, x: number) {
  const i = c.green.findIndex(([end], j) => j > 0 && end >= x)
  const [a, h] = c.green[i - 1]
  const [b, k] = c.green[i]
  const slope = (k - h) / (b - a)
  return { y: h + (x - a) * slope, slope }
}
export function aimAt(from: ArcadePoint, x: number, y: number): Shot {
  const dx = x - from.x
  const dy = Math.max(0, from.y - y)
  const angle = clamp(Math.atan2(dy, Math.abs(dx)) * 180 / Math.PI, 5, 85)
  return { angle: Math.round(dx < 0 ? 180 - angle : angle),
    power: clamp(Math.round(Math.hypot(dx, dy) / 2), 8, 100) }
}
type GolfRound = {
  ball: ArcadePoint
  star: boolean
  shots: Shot[]
  status: "playing" | "won" | "lost"
}
export function start(c: Course): GolfRound {
  return { ball: { x: 41, y: c.green[0][1] - radius }, star: false, shots: [], status: "playing" }
}
export function score(c: Course, r: GolfRound) {
  if (r.status !== "won") return 0
  return 1000 + (c.par + 2 - r.shots.length) * 200 + Number(r.star) * 350
}

// Simulate in fixed steps, independently of display refresh. The preview and
// the played shot consume exactly the same samples (one per 1/60 s).
export function simulate(c: Course, r: GolfRound, shot: Shot) {
  let { x, y } = r.ball
  const a = shot.angle * Math.PI / 180
  let vx = Math.cos(a) * shot.power * 3.5
  let vy = -Math.sin(a) * shot.power * 3.5
  let star = r.star
  let sunk = false
  let resting = 0
  const frames = [{ x, y, star }]
  const impacts: number[] = []
  function bounce(nx: number, ny: number, depth: number, elasticity: number, grip: number) {
    x += nx * depth
    y += ny * depth
    const normal = vx * nx + vy * ny
    if (normal >= 0) return
    if (normal < -55) impacts.push(frames.length)
    const rebound = normal < -22 ? -normal * elasticity : 0
    // A headwind can press the ball into a side wall every step.
    // Preserve vertical speed on sustained contact instead of applying impact drag.
    if (ny === 0 && normal > -22) grip = 1
    vx = (vx - normal * nx) * grip + nx * rebound
    vy = (vy - normal * ny) * grip + ny * rebound
  }
  for (let i = 1; i <= 2400; i++) {
    const airborne = surface(c, x).y - y > radius + 1
    if (airborne) vx += c.wind * dt
    vy += 340 * dt
    x += vx * dt
    y += vy * dt
    if (x < radius) bounce(1, 0, radius - x, .69, .94)
    if (x > 360 - radius) bounce(-1, 0, x + radius - 360, .69, .94)
    if (y < 41) bounce(0, 1, 41 - y, .65, .95)
    if (c.rock) {
      const [rx, ry] = c.rock
      const dx = x - clamp(x, rx - 11, rx + 11)
      const dy = Math.min(0, y - ry)
      const d = Math.hypot(dx, dy)
      if (d < radius && d > 0) bounce(dx / d, dy / d, radius - d, .65, .94)
    }
    for (const [bx, by] of c.springs ?? []) {
      const d = Math.hypot(x - bx, y - by)
      if (d < 21 && d > 0) bounce((x - bx) / d, (y - by) / d, 21 - d, .86, .92)
    }
    if (!star && Math.hypot(x - c.star[0], y - c.star[1]) <= 17) star = true
    if (Math.abs(x - c.cup) <= 11 && y >= surface(c, c.cup).y - 9 && vy >= -2) {
      x = c.cup
      y = surface(c, x).y
      sunk = true
    } else {
      const ground = surface(c, x)
      if (y >= ground.y - radius) {
        const sand = c.sand && x >= c.sand[0] && x <= c.sand[1]
        const length = Math.hypot(ground.slope, 1)
        const depth = y + radius - ground.y
        bounce(ground.slope / length, -1 / length, depth / length,
          sand ? .1 : .47, sand ? .65 : vy > 24 ? .82 : .985)
        y = Math.min(y, surface(c, x).y - radius)
      }
    }
    const slow = Math.hypot(vx, vy) < 9
    resting = slow ? resting + 1 : 0
    if (i % 4 === 0 || sunk || resting >= 16) frames.push({ x, y, star })
    if (sunk || resting >= 16) break
  }
  const shots = [...r.shots, shot]
  const next: GolfRound = { shots, ball: { x, y }, star,
    status: sunk ? "won" : shots.length >= c.par + 2 ? "lost" : "playing" }
  return { frames, impacts, next }
}

export type GolfCampaign = { level: number; best: number[]; round: GolfRound }
export function fresh(): GolfCampaign {
  return { level: 0, best: courses.map(() => 0), round: start(courses[0]) }
}
export function save(game: GolfCampaign) {
  return JSON.stringify({ v: 1, level: game.level, best: game.best, shots: game.round.shots })
}
export function restore(raw: string | null): GolfCampaign {
  try {
    const data = JSON.parse(raw ?? "null")
    if (data?.v !== 1 || !Array.isArray(data.best) || data.best.length !== courses.length ||
      !Number.isInteger(data.level) || !courses[data.level] || !Array.isArray(data.shots)) return fresh()
    const c = courses[data.level]
    if (data.shots.length > c.par + 2) return fresh()
    for (const [i, n] of data.best.entries()) {
      if (!Number.isInteger(n) || (n && (!Array.from({ length: courses[i].par + 2 }, (_, j) =>
        1000 + j * 200).some(s => s === n || s + 350 === n) || (i && !data.best[i - 1])))) return fresh()
    }
    if (data.level && !data.best[data.level - 1]) return fresh()
    let round = start(c)
    for (const s of data.shots) {
      if (round.status !== "playing" || !Number.isInteger(s.angle) || s.angle < 5 || s.angle > 175 ||
        !Number.isInteger(s.power) || s.power < 8 || s.power > 100) return fresh()
      round = simulate(c, round, { angle: s.angle, power: s.power }).next
    }
    if (data.best[data.level] < score(c, round)) return fresh()
    return { level: data.level, best: data.best, round }
  } catch { return fresh() }
}
