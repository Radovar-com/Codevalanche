export const lastExpedition = 12
export type DiceAction = 0 | 1 | 2 | 3 | 4 | "roll" | "attack" | "wish" | "echo" | "fire" | "luck" | "heal"
export type Hunt = {
  expedition: number
  enemy: number
  life: number
  hp: number
  points: number
  dice: number[]
  held: boolean[]
  rolls: number
  wish: boolean
  power: "echo" | "fire" | null
  boon: "luck" | "heal" | null
  seed: number
  phase: "fight" | "reward" | "won" | "lost"
}

export function maximum(expedition: number, enemy: number) {
  return Math.round([85, 180, 295][enemy] * (1 + (expedition - 1) * 0.065))
}

export function strike(s: Hunt) {
  const count = Array<number>(7).fill(0)
  for (const face of s.dice) count[face]++
  const [a, b] = count.slice(1).sort((x, y) => y - x)
  const straight = a === 1 && (!count[1] || !count[6])
  const base = a === 5 ? 10 : a === 4 ? 7 : a === 3 ? b === 2 ? 5 : 4 :
    a === 2 ? b === 2 ? 3 : 2 : straight ? 6 : 1
  const sum = s.dice.reduce((x, y) => x + y, 0)
  const mult = base + Number(s.power === "echo")
  const weak = [count[6] >= 2, straight || base === 5, a >= 4][s.enemy]
  const bonus = (s.power === "fire" ? 12 * count[6] : 0) + (weak ? [10, 30, 50][s.enemy] : 0)
  return { sum, base, mult, weak, bonus, damage: sum * mult + bonus }
}

// One companion intervention per expedition. Gold dice are never touched.
export function wish(s: Hunt) {
  if (!s.wish || s.phase !== "fight") return null
  let best: { index: number; face: number; damage: number } | null = null
  let max = strike(s).damage
  for (let index = 0; index < 5; index++) {
    if (s.held[index]) continue
    const dice = s.dice.slice()
    for (let face = 1; face <= 6; face++) {
      dice[index] = face
      const { damage } = strike({ ...s, dice })
      if (damage > max) {
        best = { index, face, damage }
        max = damage
      }
    }
  }
  return best
}

function roll(s: Hunt, fresh: boolean): Hunt {
  const held = fresh ? Array<boolean>(5).fill(false) : s.held
  let seed = s.seed
  const dice = s.dice.map((v, i) => {
    if (held[i]) return v
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return 1 + Math.floor(6 * seed / 4294967296)
  })
  return { ...s, seed, dice, held, rolls: fresh ? 2 + Number(s.boon === "luck") : s.rolls - 1 }
}

function start(expedition: number, seed: number): Hunt {
  const initial: Hunt = {
    expedition, seed, enemy: 0, life: 4, hp: maximum(expedition, 0), points: 0,
    dice: [6, 6, 4, 4, 2], held: [true, true, true, true, false], rolls: 2,
    wish: true, power: null, boon: null, phase: "fight"
  }
  return expedition === 1 ? initial : roll(initial, true)
}

function play(s: Hunt, action: DiceAction): Hunt {
  if (s.phase === "reward") {
    const next = { ...s, enemy: s.enemy + 1, hp: maximum(s.expedition, s.enemy + 1), phase: "fight" as const }
    if (!s.enemy && (action === "echo" || action === "fire")) {
      return roll({ ...next, power: action }, true)
    }
    if (s.enemy === 1 && (action === "luck" || action === "heal")) {
      return roll({ ...next, boon: action, life: s.life + (action === "heal" ? 2 : 0) }, true)
    }
    return s
  }
  if (s.phase !== "fight") return s
  if (typeof action === "number") {
    if (!Number.isInteger(action) || action < 0 || action > 4) return s
    return { ...s, held: s.held.map((v, i) => i === action ? !v : v) }
  }
  if (action === "roll" && s.rolls && !s.held.every(Boolean)) return roll(s, false)
  if (action === "wish") {
    const change = wish(s)
    if (!change) return s
    const dice = s.dice.slice()
    dice[change.index] = change.face
    return { ...s, wish: false, dice }
  }
  if (action !== "attack") return s
  const { damage } = strike(s)
  const hp = Math.max(0, s.hp - damage)
  const points = s.points + damage + (!hp ? s.life * 15 : 0)
  if (!hp) return { ...s, hp, points, phase: s.enemy === 2 ? "won" : "reward" }
  if (s.life === 1) return { ...s, life: 0, hp, points, phase: "lost" }
  return roll({ ...s, hp, points, life: s.life - 1 }, true)
}

// Encode each hand as a five-bit lock mask and an action. Replaying a bounded
// history also validates the HP, power choices, random stream and score.
const commands = ["roll", "attack", "wish", "echo", "fire", "luck", "heal"] as const
export type DiceRun = { state: Hunt; initial: number; history: string; best: number }

export function newRun(expedition = 1, best = 0, initial = Math.floor(Math.random() * 4294967296)): DiceRun {
  return { state: start(expedition, initial), initial, history: "", best }
}

function mask(s: Hunt) {
  return s.held.reduce((n, v, i) => n | (Number(v) << i), 0).toString(32)
}

export function advance(run: DiceRun, action: DiceAction): DiceRun {
  const state = play(run.state, action)
  if (state === run.state) return run
  const history = typeof action === "number" ? run.history :
    run.history + mask(run.state) + commands.indexOf(action)
  return { ...run, state, history, best: Math.max(run.best, state.points) }
}

export function encode(run: DiceRun) {
  return JSON.stringify({ v: 1, level: run.state.expedition, seed: run.initial, best: run.best,
    moves: run.history + mask(run.state) })
}

export function restore(raw: string | null): DiceRun {
  try {
    if (raw && raw.length < 512) {
      const { v, level, seed, best, moves } = JSON.parse(raw)
      const valid = (n: number, max: number) => Number.isInteger(n) && n >= 0 && n <= max
      if (v === 1 && valid(level, lastExpedition) && level > 0 && valid(seed, 4294967295) &&
          valid(best, 10000) && typeof moves === "string" && moves.length <= 81 &&
          /^(?:[0-9a-v][0-6])*[0-9a-v]$/.test(moves)) {
        let run = newRun(level, best, seed)
        for (let i = 0; i < moves.length; i += 2) {
          const bits = parseInt(moves[i], 32)
          if (run.state.phase !== "fight" && mask(run.state) !== moves[i]) return newRun()
          run.state.held = run.state.held.map((_, j) => !!(bits & (1 << j)))
          if (i + 1 === moves.length) return run.best === best ? run : newRun()
          const next = advance(run, commands[Number(moves[i + 1])])
          if (next === run) return newRun()
          run = next
        }
      }
    }
    return newRun()
  } catch {
    // A corrupt or obsolete save starts a new round.
    return newRun()
  }
}
