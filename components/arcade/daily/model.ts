import stageData from "./stages.json" with { type: "json" }
import { ArcadeError } from "../../../lib/contracts/arcade/errors.ts"
import type { ArcadeStorage } from "../storage.ts"
import { parseGame, restoreGame, saveGame, solve, start, type GameSpec } from "../workshop/engine.ts"

const DAY = 86_400_000
export function utcDay(now = Date.now()) { return new Date(now).toISOString().slice(0,10) }
function serial(day: string) {
  const ms = Date.parse(day + "T00:00:00Z")
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(ms) || utcDay(ms) !== day) throw new ArcadeError("bad_day")
  return ms / DAY
}

// V1: retain the seed, fallbacks and order when changing the layout or locale.
// Generated geometry is tested with the very same movement rules the player uses.
const stages = stageData as GameSpec[]

function stage(day: number, index: number) {
  let seed = Math.imul(day + 1, 0x9e3779b1) ^ Math.imul(index + 1, 0x7f4a7c15)
  function random(n: number) {
    seed = (Math.imul(seed,1664525) + 1013904223) >>> 0
    return Math.floor(seed / 4294967296 * n)
  }
  const spec = stages[index]
  const min = [10,6,11][index], max = [17,11,16][index], slack = [6,4,4][index]
  // Keep the search bounded even on slow devices. Avoid starts and ends near
  // opposite corners. The remaining two rounds reward choosing the right order.
  for (let attempt=0; attempt<24; attempt++) {
    const cells = Array<string>(49).fill(".")
    const positions = Array.from({length:49}, (_,i)=>i)
    if (index===2) {
      const corner = [0,6,48,42][day & 3]
      cells[corner] = "@"
      cells[48-corner] = "*"
      positions.splice(positions.indexOf(corner),1)
      positions.splice(positions.indexOf(48-corner),1)
    }
    const items = ["@***!!","@**E!","!!!"][index] + "#".repeat(7 + random(4))
    for (const tile of items) {
      const [pos] = positions.splice(random(positions.length),1)
      cells[pos] = tile
    }
    const board = Array.from({length:7},(_,i)=>cells.slice(i*7,i*7+7).join(""))
    const solution = solve({...spec,board,turns:max})
    if (solution && solution.length>=min) {
      return parseGame(JSON.stringify({...spec,board,turns:solution.length+slack}))
    }
  }
  // Reflections preserve reachability, including the horizontal/vertical beams.
  const board = spec.board.map(row=>day & 1 ? [...row].reverse().join("") : row)
  if (day & 2) board.reverse()
  return parseGame(JSON.stringify({...spec,board}))
}

function dailyGames(day: string): GameSpec[] {
  const id = serial(day)
  return stages.map((_,i)=>stage(id,i))
}

type DayRecord = {
  version: 1
  day: string
  active: number
  previous: number
  moves: string[]
  best: string[]
}
const empty = (day:string, previous=0): DayRecord => ({
  version:1, day, previous, active:0, moves:["","",""], best:["","",""],
})
function replay(game:GameSpec, moves:string) {
  return saveGame(game,{...start(game),moves})
}
function points(game:GameSpec,moves:string) {
  if (!moves) return 0
  const won = restoreGame(game,replay(game,moves))
  if (won.status !== "won") throw new ArcadeError("daily_unfinished")
  return won.score
}
function read(raw:string|null, day:string, games:GameSpec[]) {
  if (raw===null) return empty(day)
  if (raw.length>1024) throw new ArcadeError("daily_size")
  const data = JSON.parse(raw) as DayRecord
  if (!data || data.version!==1 || Object.keys(data).length!==6 ||
    typeof data.day!=="string" || data.day>day || !Number.isInteger(data.active) || data.active<0 || data.active>2 ||
    !Number.isSafeInteger(data.previous) || data.previous<0 || data.previous>3652425 ||
    ![data.moves,data.best].every(a=>Array.isArray(a)&&a.length===3&&a.every(v=>typeof v==="string"&&v.length<=60)))
    throw new ArcadeError("daily_version")
  const age = serial(day)-serial(data.day)
  const source = age===0 ? games : dailyGames(data.day)
  source.forEach((g,i)=>{
    const state = restoreGame(g,replay(g,data.moves[i]))
    const best = points(g,data.best[i])
    if (state.status==="won" && state.score>best) throw new ArcadeError("daily_no_win")
  })
  if (!age) return data
  return empty(day, age===1 && data.best.every(Boolean) ? data.previous + 1 : 0)
}
export function dailyKey(rootKey:string) { return rootKey+".daily.v1" }

/** One profile-scoped slot, guarded against unknown formats and stale snapshots.
 * Scores are always derived from verified move sequences. Only the prior streak
 * is a local counter, never submitted to a leaderboard. */
export function openDaily(rootKey:string,storage:ArcadeStorage|undefined,day=utcDay()) {
  const games = dailyGames(day)
  const key = dailyKey(rootKey)
  let data=empty(day), saved:string|null = null, temporary=!storage || !rootKey.trim()
  if (!temporary && storage) {
    try {
      saved=storage.getItem(key)
      data=read(saved,day,games)
    } catch { temporary=true }
  }
  function snapshot() {
    const scores = games.map((g,i)=>points(g,data.best[i]))
    const count = scores.filter(Boolean).length
    const resume = games.map((g,i)=>data.moves[i] ? replay(g,data.moves[i]) : null)
    const activeStatus = restoreGame(games[data.active],resume[data.active]).status
    return { day,games,temporary,active:data.active,activeStatus,resume,scores,count,
      streak:data.previous+Number(count===3),total:scores.reduce((a,b)=>a+b,0) }
  }
  function persist() {
    if (!temporary && storage) {
      try {
        if (storage.getItem(key)!==saved) throw new ArcadeError("daily_changed")
        const raw = JSON.stringify(data)
        storage.setItem(key,raw)
        saved = raw
      } catch { temporary=true }
    }
    return snapshot()
  }
  function select(index:number) {
    if (!Number.isInteger(index) || index<0 || index>=games.length) throw new ArcadeError("daily_round")
    data.active=index
    return persist()
  }
  function commit(index:number,raw:string) {
    if (index!==data.active) throw new ArcadeError("daily_inactive")
    const game=games[index]
    const state=restoreGame(game,raw)
    data.moves[index]=state.moves
    if (state.status==="won" && state.score>points(game,data.best[index])) data.best[index]=state.moves
    return persist()
  }
  return { snapshot,select,commit }
}
export type DailySnapshot = ReturnType<ReturnType<typeof openDaily>["snapshot"]>
