import { ArcadeError } from "../../../lib/contracts/arcade/errors.ts"
import type { BloomAction, GameState, BloomLevel } from "./contract.ts"
import { dailyLevel, levels, starsFor } from "./campaign.ts"
import { createGame, play, status } from "./engine.ts"

type Preferences = { muted: boolean; music: number; effects: number; assist: boolean }
type RecordEntry = { score: number; stars: number; path: BloomAction[] }
export type BloomProgress = {
  version: 1
  current: string
  slots: Record<string, RecordEntry>
  settings: Preferences
}

const emptyEntry = (): RecordEntry => ({ score: 0, stars: 0, path: [] })
const initial = (): BloomProgress => ({
  version: 1, current: "1", slots: {},
  settings: { muted: true, music: 24, effects: 44, assist: true },
})

/** Local calendar date, frozen during an attempt, including across midnight. */
export function today(d = new Date()): string {
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(v => String(v).padStart(2, "0")).join("-")
}
export function lookup(key: string): BloomLevel {
  if (key.includes("-")) return dailyLevel(key)
  return levels[Number(key) - 1]
}
export function frontier(p: BloomProgress): number {
  return levels.find(l => !p.slots[String(l.id)]?.stars)?.id ?? levels.length
}
export function totalStars(p: BloomProgress): number {
  return levels.reduce((n, l) => n + (p.slots[String(l.id)]?.stars || 0), 0)
}
export function resume(p: BloomProgress): GameState {
  const level = lookup(p.current)
  let state = createGame(level)
  for (const action of p.slots[p.current]?.path ?? []) {
    const turn = play(level, state, action)
    if (!turn) throw new ArcadeError("bad_replay")
    state = turn.state
  }
  return state
}
function validKey(s: string): boolean {
  if (/^[1-9]\d?$/.test(s)) return Number(s) <= levels.length
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(s + "T12:00:00Z")
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0,10) === s
}
function int(v: unknown, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max
}
function actionOk(v: BloomAction): boolean {
  return !!v && (v.type === "swap" ? int(v.a,48) && int(v.b,48) : v.type === "power" && int(v.at,48))
}
function decode(raw: string): BloomProgress {
  if (raw.length > 256000) throw new ArcadeError("save_size")
  const p: BloomProgress = JSON.parse(raw)
  if (!p || p.version !== 1 || typeof p.current !== "string" || !validKey(p.current) ||
    !p.slots || Array.isArray(p.slots) || typeof p.slots !== "object" || Object.keys(p.slots).length > levels.length + 14)
    throw new ArcadeError("save_shape")
  const settings = p.settings
  if (!settings || typeof settings.muted !== "boolean" || typeof settings.assist !== "boolean" ||
    !int(settings.music,100) || !int(settings.effects,100)) throw new ArcadeError("save_settings")
  for (const [k,v] of Object.entries(p.slots)) {
    if (!validKey(k) || !v || !int(v.score,1e9) || !int(v.stars,3) ||
      !Array.isArray(v.path) || v.path.length > 128 || !v.path.every(actionOk))
      throw new ArcadeError("save_round")
  }
  if (!p.current.includes("-") && Number(p.current) > frontier(p)) throw new ArcadeError("save_locked")
  return p
}
export function openRound(p: BloomProgress, key: string, restart: boolean): BloomProgress {
  if (!validKey(key) || (!key.includes("-") && Number(key) > frontier(p))) return p
  const old = p.slots[key] ?? emptyEntry()
  const slots = { ...p.slots, [key]: restart ? { ...old, path: [] } : old }
  // At most fourteen recent dailies on disk. A round never changes until the player leaves it.
  for (const k of Object.keys(slots).filter(k => k.includes("-") && k !== key).sort().reverse().slice(13)) delete slots[k]
  return { ...p, current: key, slots }
}
export function advance(p: BloomProgress, action: BloomAction, result: GameState, level: BloomLevel): BloomProgress {
  const slot = p.slots[p.current] ?? emptyEntry()
  const won = status(result) === "won"
  return { ...p, slots: { ...p.slots, [p.current]: {
    score: won ? Math.max(slot.score, result.score) : slot.score,
    stars: won ? Math.max(slot.stars, starsFor(level,result)) : slot.stars,
    path: [...slot.path, action],
  } } }
}

type SaveStatus = "ok" | "changed" | "unavailable" | "damaged"
interface SavePort {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** Synchronous, per profile. No listeners on project files, no uploads. */
export function openBook(key: string, port: SavePort) {
  let previous: string | null = null
  // A fallback board can be played in memory. It never replaces unreadable data.
  // Only an explicit successful read can re-enable writes for this book.
  let blocked: "damaged" | "unavailable" | null = null
  function read(): { p: BloomProgress; state: GameState; issue: SaveStatus } {
    let issue: "damaged" | "unavailable" = "unavailable"
    try {
      previous = port.getItem(key)
      issue = "damaged"
      const p = previous === null ? initial() : decode(previous)
      const state = resume(p)
      blocked = null
      return { p, state, issue: "ok" }
    } catch {
      blocked = issue
      const p = initial()
      return { p, state: resume(p), issue }
    }
  }
  function write(p: BloomProgress): SaveStatus {
    if (blocked) return blocked
    try {
      const value = JSON.stringify(p)
      if (port.getItem(key) !== previous) return "changed"
      port.setItem(key, value)
      previous = value
      return "ok"
    } catch { return "unavailable" }
  }
  return { read, write }
}
