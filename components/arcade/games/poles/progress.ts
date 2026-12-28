import { levels } from "./levels.ts"
import { step, won, type PolesDirection } from "./logic.ts"

export type PolesProgress = { level: number; path: string; best: string[]; undone?: true }
export const moveLimit = 4096
export const fresh = (): PolesProgress => ({ level: 0, path: "", best: [] })
export function replay(level: number, path: string) {
  const b = levels[level]
  let p = b.start
  for (const input of path) {
    const next = step(b, p, Number(input) as PolesDirection)
    if (p === next) return null
    p = next
  }
  return p
}
export function restore(raw: string | null): PolesProgress {
  try {
    const data = JSON.parse(raw ?? "null")
    const best: string[] = []
    const valid = (s: unknown): s is string => typeof s === "string" && s.length <= moveLimit && !/[^0-3]/.test(s)
    if (Array.isArray(data?.best)) {
      for (const s of data.best.slice(0, levels.length)) {
        const p = valid(s) && replay(best.length, s)
        if (!p || !won(levels[best.length], p)) break
        best.push(s)
      }
    }
    const level = Number.isInteger(data?.level) && data.level >= 0 && data.level <= best.length && data.level < levels.length
      ? data.level : Math.min(levels.length - 1, best.length)
    const p = valid(data?.path) && replay(level, data.path)
    const path = p && (!won(levels[level], p) || best[level]?.length <= data.path.length) ? data.path : ""
    return { level, path, best, ...(data?.undone === true ? { undone: true } : {}) }
  } catch {
    return fresh()
  }
}
export function undoLast(state: PolesProgress): PolesProgress {
  if (!state.path || state.undone) return state
  const p = replay(state.level, state.path)
  if (!p || won(levels[state.level], p)) return state
  return { ...state, path: state.path.slice(0, -1), undone: true }
}
export function move(state: PolesProgress, d: PolesDirection): PolesProgress {
  const { level, path } = state, b = levels[level]
  if (path.length >= moveLimit) return state
  const p = replay(level, path)!
  const next = step(b, p, d)
  if (p === next) return state
  const trail = path + d
  const best = state.best.slice()
  if (won(b, next) && (!best[level] || best[level].length > trail.length)) best[level] = trail
  return { level, path: trail, best }
}
export const score = (level: number, count: number, par: number) =>
  (level + 1) * 100 + Math.round(1000 * par / count)
