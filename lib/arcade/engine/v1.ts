import { offlineDocument } from "./offline.ts"
import { actions, GameError, type CraftedAction, type CraftedFault, type GameSpec, type GraphNode, type CraftedState, type CraftedStatus } from "../contracts/v1.ts"

const fail = (code: CraftedFault): never => { throw new GameError(code) }
const keys = ["version","title","mechanic","theme","avatar","difficulty","turns","colors","board"]
export const maxGameBytes = 4096

// Only plain data crosses this boundary. Reject duplicate keys too, including
// escaped spellings, before rebuilding a fresh value from approved fields.
function json(raw: string, fields: string[]) {
  if (typeof raw !== "string" || raw.length > maxGameBytes || new TextEncoder().encode(raw).length > maxGameBytes) fail("size")
  let obj: unknown
  try { obj = JSON.parse(raw) } catch { return fail("json") }
  if (!obj || typeof obj !== "object" || Array.isArray(obj) ||
      Object.keys(obj).length !== fields.length || !fields.every(k => Object.hasOwn(obj,k)) ||
      (raw.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length ?? 0) !== fields.length) return fail("shape")
  return obj as Record<string, unknown>
}

export function parseGame(raw: string): GameSpec {
  const {version,title,mechanic,theme,avatar,difficulty,turns,colors,board} = json(raw, keys)
  if (version !== 1) return fail("shape")
  if (typeof title !== "string" || title.length > 52 || !title.trim() ||
      !/^[\p{L}\p{M}\p{N} .,!‘’'\-]+$/u.test(title) || !/[\p{L}\p{N}]/u.test(title)) return fail("title")
  if ((mechanic !== "collect" && mechanic !== "puzzle" && mechanic !== "avoid") ||
      (theme !== "forest" && theme !== "space" && theme !== "ocean") ||
      (avatar !== "cat" && avatar !== "fox" && avatar !== "robot") ||
      (difficulty !== 1 && difficulty !== 2 && difficulty !== 3) ||
      typeof turns !== "number" || !Number.isInteger(turns) || turns < 3 || turns > 60) return fail("rules")
  if (!Array.isArray(colors) || colors.length !== 3 ||
      !colors.every(c => typeof c === "string" && /^#[\da-fA-F]{6}$/.test(c)) ||
      new Set(colors.map(c => c.toLowerCase())).size !== 3) return fail("colors")
  if (!Array.isArray(board) || board.length !== 7 ||
      !board.every(row => typeof row === "string" && /^[.#@*!E]{7}$/.test(row))) return fail("board")
  const cells = board.join("")
  const count = (tile: string) => cells.split(tile).length - 1
  if (count("@") !== 1 || count("E") !== Number(mechanic === "puzzle") ||
      count("*") < 1 || count("*") > (mechanic === "avoid" ? 1 : 5) ||
      count("!") > 8 || (mechanic === "avoid" && !count("!"))) return fail("tiles")
  const game: GameSpec = {version,title:title.trim(),mechanic,theme,avatar,
    colors:[colors[0],colors[1],colors[2]],difficulty,board:board.slice(),turns}
  if (!solve(game)) return fail("unsolved")
  return game
}

const pulse = ["", "h-v-", "hv", "hvx"]
export function rhythm(game: GameSpec) { return game.mechanic === "avoid" ? pulse[game.difficulty] : "-" }
const deltas = [-1,1,-7,7,0]
function neighbor(cell: number, d: number) {
  const to = cell + deltas[d]
  return to < 0 || to > 48 || (d === 0 && cell % 7 === 0) || (d === 1 && cell % 7 === 6) ? -1 : to
}
export function rays(game: GameSpec, turn: number): number[] {
  const cycle = rhythm(game), beam = cycle[turn % cycle.length]
  if (beam === "-") return []
  const tiles = game.board.join("")
  const danger = new Set<number>()
  for (let i = 0; i < 49; i++) {
    if (tiles[i] !== "!") continue
    for (let d = 0; d < 4; d++) {
      if ((beam === "h" && d > 1) || (beam === "v" && d < 2)) continue
      for (let n = neighbor(i,d); n >= 0 && tiles[n] !== "#"; n = neighbor(n,d)) {
        if (tiles[n] !== "!") danger.add(n)
      }
    }
  }
  return [...danger]
}

export function start(game: GameSpec): CraftedState {
  return { cell:game.board.join("").indexOf("@"), mask:0, moves:"", score:0, status:"playing" }
}

export function stars(mask: number) {
  let n = 0
  for (let bits = mask; bits; bits &= bits - 1) n++
  return n
}

function rules(game: GameSpec) {
  const tiles = game.board.join("")
  const items = Array.from(tiles, (c,i) => c === "*" ? i : -1).filter(i => i !== -1)
  const all = (1 << items.length) - 1
  const danger = Array.from(rhythm(game), (_, i) => new Set(rays(game,i)))
  return (s: CraftedState, action: CraftedAction): CraftedState => {
    const d = actions.indexOf(action)
    if (s.status !== "playing" || d < 0 || (action === "W" && game.mechanic !== "avoid")) return s
    let cell = s.cell, mask = s.mask
    const moves = s.moves + action
    let status: CraftedStatus = "playing"
    do {
      const next = neighbor(cell,d)
      if (next < 0 || tiles[next] === "#") break
      cell = next
      if (tiles[cell] === "!" || danger[s.moves.length % danger.length].has(cell)) { status = "lost"; break }
      const bit = items.indexOf(cell)
      if (bit !== -1) mask |= 1 << bit
      if (mask === all && (game.mechanic !== "puzzle" || tiles[cell] === "E")) { status = "won"; break }
    } while (game.mechanic === "puzzle")
    if (cell === s.cell && action !== "W") return s
    if (moves.length >= game.turns && status === "playing") status = "lost"
    const score = game.difficulty * (100 * stars(mask) + (status === "won" ? 300 + 10 * (game.turns - moves.length) : 0))
    return { cell, mask, moves, status, score }
  }
}

export function step(game: GameSpec, state: CraftedState, action: CraftedAction) { return rules(game)(state, action) }

// No more than 49 cells × 32 item masks for collect / puzzle or 49 × 4
// timings for avoid. BFS returns the shortest solution in stable action order.
export function solve(game: GameSpec, initial = start(game)): string | null {
  const next = rules(game), period = rhythm(game).length
  const key = (s: CraftedState) => (s.mask * 49 + s.cell) * period + s.moves.length % period
  const seen = new Set([key(initial)])
  const queue = [initial]
  for (const s of queue) {
    if (s.status === "won") return s.moves.slice(initial.moves.length)
    if (s.status !== "playing") continue
    for (const a of actions) {
      const after = next(s,a)
      if (after.status === "lost" || seen.has(key(after))) continue
      seen.add(key(after))
      queue.push(after)
    }
  }
  return null
}

// Persist the validated spec and command history, never a client-provided score.
export function saveGame(game: GameSpec, state: CraftedState) {
  return JSON.stringify({ version:1, spec:JSON.stringify(game,keys), moves:state.moves })
}
export function restoreGame(game: GameSpec, raw?: string | null): CraftedState {
  let state = start(game)
  if (raw == null) return state
  const saved = json(raw, ["version","spec","moves"])
  if (saved.version !== 1 || saved.spec !== JSON.stringify(game,keys) || typeof saved.moves !== "string" ||
      saved.moves.length > game.turns || !/^[LRUDW]*$/.test(saved.moves)) return fail("save")
  const next = rules(game)
  for (const token of saved.moves) {
    const after = next(state, token as CraftedAction)
    if (after === state) return fail("save")
    state = after
  }
  return state
}

// Compile the shipping rules into a finite graph for the standalone document.
// A later arrival can only have fewer turns left. The reader also enforces the
// turn limit, so equivalent cells, masks and pulse phases share one node.
export function compileGame(game: GameSpec) {
  const validated = parseGame(JSON.stringify(game))
  const next = rules(validated), cycle = rhythm(validated)
  const ids = new Map<string,number>(), queue: CraftedState[] = [], nodes: GraphNode[] = []
  function add(s: CraftedState) {
    const key = [s.cell,s.mask,s.status,s.moves.length % cycle.length].join("/")
    const prior = ids.get(key)
    if (prior !== undefined) return prior
    const index = queue.length
    ids.set(key,index)
    queue.push(s)
    return index
  }
  add(start(validated))
  for (const s of queue) {
    const edges = actions.map(action => {
      const after = next(s,action)
      return after === s ? -1 : add(after)
    })
    const bonus = s.status === "won" ? (validated.turns - s.moves.length) * 10 * validated.difficulty : 0
    nodes.push([s.cell,s.mask,s.status,s.score - bonus,edges])
  }
  return {game:validated, nodes, danger:Array.from(cycle,(_,i)=>rays(validated,i))}
}
export function exportHtml(game: GameSpec, locale = "en", targetScore=0): string {
  const model=compileGame(game)
  const spec=model.game
  const peak=(300+100*(spec.board.join("").split("*").length-1)+10*(spec.turns-solve(spec)!.length))*spec.difficulty
  if(!Number.isSafeInteger(targetScore)||targetScore<0||targetScore>peak) return fail("rules")
  return offlineDocument(model,locale,targetScore)
}
