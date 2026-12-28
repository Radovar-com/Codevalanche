// The only durable game state is a short list of legal inputs. Replay also
// recalculates rewards, so a partially written save cannot supply a board.
export type ReefMove = { slot: number; rotation: number; at: number } | "mix"
export type Dive = {
  level: number
  grid: number[]
  chests: number[]
  tray: number[]
  score: number
  combo: number
  limit: number
  used: number
  mixed: boolean
  end: "won" | "lost" | null
  cleared: number[]
}
const shapes = [
  "00 10 20", "00 10 01", "00 01 02 12", "00 10 20 11",
  "00 10 01 11", "00 01", "00 10 20 30", "00",
  "00 10 11 21", "00 01 11 12", "00 01 02 10 20",
]
const rotations = shapes.map(shape => {
  let cells = shape.split(" ").map(p => [Number(p[0]), Number(p[1])])
  return Array.from({length: 4}, () => {
    const w = 1 + Math.max(...cells.map(p => p[0]))
    const h = 1 + Math.max(...cells.map(p => p[1]))
    const result = { cells, w, h }
    cells = cells.map(([x, y]) => [h - 1 - y, x])
    return result
  })
})
export const form = (id: number, rotation: number) => rotations[id][rotation]
export const hue = (id: number) => [0,1,2,3,4,1,2,4,0,3,1][id]
const lines = Array.from({length:14}, (_, i) =>
  Array.from({length:7}, (_, j) => i < 7 ? i * 7 + j : j * 7 + i - 7))
const seeds = [20,2,3,7,102,120,8,16,10,11,12,15]
export const levels = seeds.length
function random(seed: number) {
  let v = seed
  return (n: number) => {
    v = (Math.imul(v, 1664525) + 1013904223) >>> 0
    return Math.floor(v / 4294967296 * n)
  }
}
function deal(level: number, used: number, mixed: boolean, rescue = false) {
  if (level === 1 && !used && !mixed) return [0,1,3]
  const pick = random(seeds[level-1]*31337 + used*743 + Number(mixed)*1217)
  const pool = [0,1,1,2,3,4,5,5,6,7,7,8,9,10]
  return [rescue ? 7 : pool[pick(pool.length)],pool[pick(pool.length)],pool[pick(pool.length)]]
}
function dive(level = 1): Dive {
  const pick = random(seeds[level-1]*1987)
  const grid = Array<number>(49).fill(-1)
  const chests = [7,22,39]
  if (level === 1) {
    const map = [".2..11.","33.4.1.",".1...33","14...22",".3.4..0","2..003.","21..22."]
    map.join("").split("").forEach((v,i) => grid[i] = v === "." ? -1 : Number(v))
  } else {
    const order = Array.from({length:49}, (_,i) => i)
    for (let i=0; i<24+level%4; i++) {
      const [id] = order.splice(pick(order.length),1)
      grid[id] = pick(5)
    }
    for (const line of lines) if (line.every(i => grid[i]>=0)) grid[line[pick(7)]]=-1
    const filled = grid.map((v,i)=>v>=0?i:-1).filter(i=>i>=0)
    chests.length=0
    while (chests.length < 3+Math.floor(level/5)) chests.push(...filled.splice(pick(filled.length),1))
  }
  return { level, grid, chests, score:0, combo:0, used:0, limit:Math.max(9,15-Math.ceil(level/2)),
    mixed:false, tray:deal(level,0,false), end:null, cleared:[] }
}
export function preview(s: Dive, slot: number, rotation: number, at: number) {
  const {w,h,cells} = form(s.tray[slot],rotation)
  const x = Math.max(0, Math.min(7-w,at%7-Math.floor((w-1)/2)))
  const y = Math.max(0, Math.min(7-h,Math.floor(at/7)-Math.floor((h-1)/2)))
  const ids = cells.map(([a,b]) => x+a+7*(y+b))
  const valid = ids.every(i => s.grid[i]<0)
  const full = valid ? lines.filter(row => row.every(i=>s.grid[i]>=0 || ids.includes(i))) : []
  return {ids,valid,full}
}
function* candidates(s: Dive) {
  for (let slot = 0; slot < 3; slot++) {
    if (s.tray[slot]<0) continue
    const seen = new Set<string>()
    for (let rotation=0; rotation<4; rotation++) {
      for (let at=0; at<49; at++) {
        const p = preview(s,slot,rotation,at)
        if (!p.valid) continue
        const key = [...p.ids].sort((a,b)=>a-b).join()
        if (seen.has(key)) continue
        seen.add(key)
        yield { move:{slot,rotation,at}, ...p }
      }
    }
  }
}
export const stuck = (s: Dive) => !!candidates(s).next().done
export function play(s: Dive, move: ReefMove): Dive | null {
  if (s.end) return null
  if (move === "mix") {
    if (s.mixed) return null
    return {...s, mixed:true, tray:deal(s.level,s.used,true,true), cleared:[]}
  }
  if (!move || typeof move !== "object") return null
  const {slot,rotation,at} = move
  if (![slot,rotation,at].every(Number.isInteger) || slot<0 || slot>2 || rotation<0 ||
    rotation>3 || at<0 || at>=49 || s.tray[slot]<0) return null
  const {ids,valid,full} = preview(s,slot,rotation,at)
  if (!valid) return null
  const grid = [...s.grid]
  const cleared = [...new Set(full.flat())]
  ids.forEach(i => grid[i] = hue(s.tray[slot]))
  cleared.forEach(i => grid[i] = -1)
  const chests = s.chests.filter(i => !cleared.includes(i))
  const combo = full.length ? Math.min(5,s.combo+1) : 0
  const used = s.used+1
  let tray = [...s.tray]
  tray[slot] = -1
  if (tray.every(i=>i<0)) tray = deal(s.level,used,s.mixed)
  const score = s.score + 5*ids.length + 100*full.length**2*combo +
    250*(s.chests.length-chests.length) + (chests.length ? 0 : (20-used)*30)
  const next = {...s,grid,cleared,chests,tray,used,score,combo}
  if (!chests.length) next.end = "won"
  else if (used>=s.limit || (s.mixed && stuck(next))) next.end = "lost"
  return next
}
// Prefer treasure and intersections, then close gaps along the remaining targets.
export function hint(s: Dive): ReefMove | null {
  if (s.end) return null
  if (s.level===1 && !s.used && !s.mixed && preview(s,0,0,24).valid) return {slot:0,rotation:0,at:24}
  let best: ReefMove | null = s.mixed ? null : "mix"
  let value = -Infinity
  const targets = lines.filter(row => row.some(i=>s.chests.includes(i)))
  for (const {move,ids,full} of candidates(s)) {
    const hits = s.chests.filter(i => full.some(row => row.includes(i))).length
    let weight = hits*1000 + full.length**2*60 + ids.length
    for (const row of targets) {
      const added = ids.filter(i=>row.includes(i)).length
      const gaps = row.filter(i=>s.grid[i]<0).length
      weight += added*15/(1+gaps-added)
    }
    if (weight>value) { best=move; value=weight }
  }
  return best
}
export function replay(level: number, moves: ReefMove[]) {
  let state = dive(level)
  for (const m of moves) {
    const next = play(state,m)
    if (!next) return null
    state = next
  }
  return state
}
type ReefSelection = { slot: number; turns: number[] }
// No board or score is trusted from storage. Only the previous tray selection
// is needed in addition to the legal moves. Null marks a consumed undo.
export type ReefLog = ReefSelection & { level:number; best:number[]; moves:ReefMove[]; previous?: ReefSelection | null }
export const start = (level=1,best:number[]=[]) : ReefLog => ({level,best,moves:[],slot:0,turns:[0,0,0]})
function validSelection(value: ReefSelection, state: Dive) {
  return Number.isInteger(value.slot) && state.tray[value.slot] >= 0 &&
    Array.isArray(value.turns) && value.turns.length === 3 &&
    value.turns.every(v => Number.isInteger(v) && v >= 0 && v < 4)
}
export function undoLast(log: ReefLog): ReefLog {
  if (!log.moves.length || log.previous === null) return log
  const current = replay(log.level, log.moves)
  if (!current || current.end) return log
  const moves = log.moves.slice(0, -1)
  const state = replay(log.level, moves)!
  const last = log.moves[log.moves.length - 1]
  // Old saves only have the placement itself, not other pieces' rotations.
  const selection = log.previous && validSelection(log.previous, state) ? log.previous :
    last === "mix" ? { slot: state.tray.findIndex(i => i >= 0), turns: [0,0,0] } :
    { slot: last.slot, turns: [0,1,2].map(i => i === last.slot ? last.rotation : 0) }
  return { ...log, moves, slot: selection.slot, turns: selection.turns, previous: null }
}
export function restore(raw: string | null): ReefLog {
  try {
    const log: ReefLog = JSON.parse(raw || "null")
    const {level,best,moves,slot,turns} = log
    if (!Array.isArray(best) || best.length>levels || !best.every(v=>Number.isSafeInteger(v)&&v>0&&v<2000000) ||
        !Number.isInteger(level) || level<1 || level>Math.min(levels,best.length+1) ||
        !Array.isArray(moves) || moves.length>15) return start()
    const state = replay(level,moves)
    if (state && validSelection(log,state) && (state.end!=="won" || best[level-1]>=state.score)) {
      const result: ReefLog = {level,best,moves,slot,turns}
      if (log.previous === null) result.previous = null
      else if (log.previous && moves.length && validSelection(log.previous, replay(level, moves.slice(0,-1))!)) {
        result.previous = {slot: log.previous.slot, turns: log.previous.turns}
      }
      return result
    }
    return start()
  } catch {
    // A corrupt or obsolete save starts a new round.
    return start()
  }
}
