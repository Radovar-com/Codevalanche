import { readSave, writeSave } from "../../saves.ts"
import type { ArcadeStage } from "../../api.ts"
import { classic, daily, replay, turns, type DockRound } from "./engine.ts"

export type DockGame = {
  mode: "classic" | "daily"
  classic: DockRound
  daily: DockRound | null
  best: number
  dailyBest: number
  solved: boolean
  hints: number
}

export function readGame(saves: ArcadeStage["saves"], today: string, seed: number): DockGame {
  return restore(readSave(saves), today, seed)
}

export function writeGame(saves: ArcadeStage["saves"], game: DockGame): boolean {
  return writeSave(saves, pack(game))
}

function pack(game: DockGame) {
  return JSON.stringify({
    version: 1, mode: game.mode, seed: game.classic.seed, moves: game.classic.moves,
    day: game.daily?.day, dailyMoves: game.daily?.moves, best: game.best,
    dailyBest: game.dailyBest, solved: game.solved, hints: game.hints,
  })
}

function record(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 999999999 ? value : 0
}

function restore(raw: string | null, today: string, seed: number): DockGame {
  const game: DockGame = {
    mode: "classic", classic: classic(seed), daily: null, best: 0, dailyBest: 0, solved: false, hints: 0,
  }
  if (!raw || raw.length > 22000) return game
  try {
    const data = JSON.parse(raw)
    if (data?.version !== 1) return game
    if (Number.isInteger(data.seed) && data.seed > 0 && data.seed <= 0xffffffff) {
      game.classic = replay(classic(data.seed), data.moves) ?? game.classic
    }
    game.best = Math.max(record(data.best), game.classic.score)
    if (data.day === today) {
      const round = replay(daily(today), data.dailyMoves)
      if (round) {
        game.daily = round
        game.dailyBest = Math.max(record(data.dailyBest), round.score)
        game.solved = round.outcome === "won" || data.solved === true
        game.hints = data.hints === 1 || data.hints === 2 ? data.hints : 0
        if (data.mode === "daily") game.mode = "daily"
      }
    }
    return game
  } catch {
    // Unreadable or truncated storage leaves a playable opening, with whatever was already checked.
    return game
  }
}

export function updateRound(game: DockGame, round: DockRound): DockGame {
  if (round.day) {
    return {
      ...game, daily: round, dailyBest: Math.max(game.dailyBest, round.score),
      solved: game.solved || round.outcome === "won", hints: turns(round) ? game.hints : 0,
    }
  }
  return { ...game, classic: round, best: Math.max(game.best, round.score) }
}

export function todayGame(game: DockGame, day: string): DockGame {
  if (game.daily?.day === day) return { ...game, mode: "daily" }
  return { ...game, mode: "daily", daily: daily(day), dailyBest: 0, solved: false, hints: 0 }
}
