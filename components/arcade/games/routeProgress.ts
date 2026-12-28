import { readSave, writeSave } from "../saves.ts"
import type { ArcadeStage } from "../api.ts"

/** What Express and Air Mail share: one choice per turn, a delivery goal and a campaign rebuilt from its routes. */
export type RouteStage = { level: number; goal: number; perfect: number }
export type RouteRound<Move> = { moves: Move[]; delivered: number; score: number }
export type RouteRules<Version extends string, Move, Stage extends RouteStage, Round extends RouteRound<Move>> = {
  version: Version
  levels: number
  stage(level: number): Stage
  replay(stage: Stage, moves: unknown): Round | null
  finished(stage: Stage, round: Round): boolean
  advance(stage: Stage, round: Round, move: Move): Round | null
}
export type RouteSave<Version extends string, Move> = {
  version: Version
  level: number
  moves: Move[]
  records: Move[][]
  undone?: true
}

export function routeProgress<Version extends string, Move, Stage extends RouteStage, Round extends RouteRound<Move>>(
  rules: RouteRules<Version, Move, Stage, Round>,
) {
  type RouteBook = RouteSave<Version, Move>
  const { version, levels, replay, finished } = rules
  const initial = (): RouteBook => ({ version, level: 1, moves: [], records: [] })

  function restore(raw: string | null): RouteBook {
    if (!raw || raw.length > 2048) return initial()
    try {
      const data: RouteBook = JSON.parse(raw)
      if (data.version !== version || !Array.isArray(data.records) ||
        data.records.length > levels || !Number.isInteger(data.level) ||
        data.level < 1 || data.level > Math.min(levels, data.records.length + 1)) return initial()
      // Rebuild every unlocked level from its winning route. Never load a score directly.
      for (const [i, moves] of data.records.entries()) {
        const stage = rules.stage(i + 1)
        const round = replay(stage, moves)
        if (!round || !finished(stage, round) || round.delivered < stage.goal) return initial()
      }
      const stage = rules.stage(data.level)
      const active = replay(stage, data.moves)
      if (!active) return initial()
      if (finished(stage, active) && active.delivered >= stage.goal) {
        const best = replay(stage, data.records[data.level - 1])
        if (!best || active.score > best.score) return initial()
      }
      return { version, level: data.level, records: data.records, moves: data.moves,
        ...(data.undone === true ? { undone: true } : {}) }
    } catch {
      return initial()
    }
  }

  function undoLast(data: RouteBook, stage = rules.stage(data.level)): RouteBook {
    if (data.undone || !data.moves.length || stage.level !== data.level) return data
    const round = replay(stage, data.moves)
    if (!round || finished(stage, round)) return data
    return { ...data, moves: data.moves.slice(0, -1), undone: true }
  }

  const load = (saves: ArcadeStage["saves"]): RouteBook => restore(readSave(saves))
  const save = (saves: ArcadeStage["saves"], data: RouteBook) => writeSave(saves, JSON.stringify(data))

  return { initial, restore, undoLast, load, save }
}
