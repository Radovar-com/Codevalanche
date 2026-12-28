import test from "node:test"
import assert from "node:assert/strict"
import {
  classic, daily, firstMove, fits, form, level, LIMIT, play, replay, SIZE,
  suggest, TARGET, turns, variants, type DockMove, type DockRound,
} from "../../../components/arcade/games/blocks/engine.ts"
import { readGame, todayGame, updateRound, writeGame } from "../../../components/arcade/games/blocks/save.ts"

const restore = (raw: string | null, today: string, seed: number) => readGame({ read: () => raw, write() {} }, today, seed)
function pack(game: Parameters<typeof writeGame>[1]) {
  let saved = ""
  assert.ok(writeGame({ read: () => null, write: raw => { saved = raw } }, game))
  return saved
}

const day = "2026-12-27"
const opening: DockMove = { slot: 0, angle: 0, at: 44 }
const empty = () => Array<number>(SIZE ** 2).fill(0)

test("blocks · host port reads and writes V1 and recovers after storage errors", () => {
  const v1 = '{"version":1,"mode":"classic","seed":123,"moves":"As","best":315,"dailyBest":0,"solved":false,"hints":0}'
  let raw: string | null = v1
  let unavailable = false
  const saves = {
    read() {
      if (unavailable) throw new Error("read")
      return raw
    },
    write(value: string) {
      if (unavailable) throw new Error("write")
      raw = value
    },
  }
  const game = readGame(saves, day, 9)
  assert.equal(game.classic.score, 315)
  raw = null
  assert.deepEqual(readGame(saves, day, 9), restore(null, day, 9))
  assert.equal(writeGame(saves, game), true)
  assert.equal(raw, v1)
  unavailable = true
  assert.deepEqual(readGame(saves, day, 9), restore(null, day, 9))
  const next = todayGame(game, day)
  assert.equal(writeGame(saves, next), false)
  assert.equal(raw, v1)
  unavailable = false
  assert.equal(writeGame(saves, next), true)
  assert.deepEqual(readGame(saves, day, 9), next)
})

function finish(start: DockRound, choose: (round: DockRound) => DockMove | null) {
  let round = start
  while (round.outcome === "playing") {
    const move = choose(round)
    assert.ok(move)
    assert.ok(turns(round) < 500)
    round = play(round, move)!.next
  }
  return round
}

test("blocks · opening guide completes two successive rows with gravity and a cascade bonus", () => {
  const start = classic(12)
  const { next, waves } = play(start, opening)!
  assert.deepEqual(start, classic(12))
  assert.deepEqual(waves.map(w => w.lines), [1, 1])
  assert.equal(next.score, 315)
  assert.equal(next.lines, 2)
  assert.equal(turns(next), 1)
  assert.equal(next.tray[0], null)
  assert.equal(play(next, opening), null)
  assert.ok(next.grid.slice(0, 35).every(c => c === 0))
  assert.deepEqual(replay(start, next.moves), next)
})

test("blocks · rotations stay inside the grid, no wrapping or overlaps, occupied corners may fit", () => {
  const start = classic(1)
  const bar = start.tray[0]!
  assert.equal(variants(bar).length, 2)
  assert.equal(fits(start.grid, form(bar), 5), false)
  assert.equal(fits(start.grid, form(bar), 7), false)
  assert.equal(fits(start.grid, form(bar, 1), 0), true)
  assert.equal(fits(start.grid, form(bar, 1), 35), false)
  assert.equal(play(start, { ...opening, angle: 2 }), null)
  assert.equal(play(start, { ...opening, at: -1 }), null)
  assert.equal(play(start, { ...opening, at: 0.1 }), null)
  assert.equal(play(start, { ...opening, slot: 3 }), null)
  const grid = empty()
  grid[1] = 4
  const corner = start.tray[1]!
  assert.equal(fits(grid, form(corner), 0), true)
  assert.equal(variants(corner).length, 4)
  assert.deepEqual(variants(corner).map(s => s.cells[1]), [7, 0, 1, 8])
  assert.ok(variants(corner).some(s => !fits(grid, s, 0)))
})

// Two plain crates side by side, dropped by the player to complete a prepared dock.
function dropPair(grid: number[], at: number) {
  const pair = { kind: 6, color: 2, star: false, angle: 0 }
  const turn = play({ ...classic(3), grid, tray: [pair, null, null] }, { slot: 0, angle: 0, at })
  assert.ok(turn)
  return { ...turn, points: turn.next.score - 10 }
}

test("blocks · crossing lines score together, clearing their shared cell only once", () => {
  const grid = empty()
  for (let i = 0; i < SIZE; i++) grid[i * SIZE + 2] = grid[21 + i] = 2
  grid[26] = grid[27] = 0
  const { next, waves, points } = dropPair(grid, 26)
  assert.equal(next.lines, 2)
  assert.equal(points, 400)
  assert.equal(waves.length, 1)
  assert.equal(waves[0].removed.length, 13)
  assert.deepEqual(next.grid, empty())
})

test("blocks · linked stars blast 3×3 without wrapping at the edge", () => {
  const grid = empty()
  grid.fill(2, 0, 5)
  grid[0] = 6
  grid[7] = 8
  grid[14] = grid[15] = grid[13] = 3
  const result = dropPair(grid, 5)
  assert.equal(result.points, 200)
  assert.equal(result.waves[0].removed.length, 10)
  assert.equal(result.next.grid.filter(Boolean).length, 1)
  assert.equal(result.next.grid[48], 3)
})

test("blocks · classic increases difficulty, ends after checking every remaining orientation", () => {
  const start = classic(3)
  const end = finish(start, suggest)
  assert.equal(level(start), 1)
  assert.equal(level(end), 5)
  assert.equal(end.outcome, "lost")
  assert.equal(firstMove(end), null)
  assert.equal(play(end, opening), null)
  assert.deepEqual(replay(start, end.moves), end)
  assert.equal(replay(start, end.moves + "AA"), null)
  const grid = Array<number>(49).fill(1)
  grid[0] = grid[7] = grid[14] = 0
  assert.deepEqual(firstMove({ ...start, grid, tray: [start.tray[0], null, null] }), { slot: 0, at: 0, angle: 1 })
})

test("blocks · daily solutions use legal placements, stay within the limit and replay exactly", () => {
  assert.deepEqual(daily(day), daily(day))
  assert.notDeepEqual(daily(day).grid, daily("2026-12-28").grid)
  for (let i = 0; i < 45; i++) {
    const date = new Date(Date.UTC(2026, 11, 27 + i)).toISOString().slice(0, 10)
    const start = daily(date)
    const end = finish(start, suggest)
    assert.equal(end.outcome, "won")
    assert.ok(end.lines >= TARGET && turns(end) <= LIMIT)
    assert.equal(suggest(end), null)
    assert.deepEqual(replay(start, end.moves), end)
  }
  const last = { ...classic(1), day, moves: "AA".repeat(LIMIT - 1) }
  assert.equal(play(last, opening)!.next.outcome, "lost")
  assert.equal(play({ ...last, lines: TARGET - 2 }, opening)!.next.outcome, "won")
})

test("blocks · independent saves resume both modes and preserve records on restart and rollover", () => {
  const classicGame = restore(null, day, 123)
  const after = updateRound(classicGame, play(classicGame.classic, opening)!.next)
  const chosen = todayGame(after, day)
  const solved = updateRound({ ...chosen, hints: 2 }, finish(chosen.daily!, suggest))
  assert.equal(solved.solved, true)
  assert.deepEqual(restore(pack(solved), day, 42), solved)
  const again = updateRound(solved, daily(day))
  assert.equal(again.dailyBest, solved.daily!.score)
  assert.equal(again.hints, 0)
  assert.equal(again.solved, true)
  const tomorrow = restore(pack(again), "2026-12-28", 15)
  assert.deepEqual(tomorrow, after)
  assert.equal(updateRound(tomorrow, classic(8)).best, 315)
})

test("blocks · invalid records or moves cannot inject positions or scores into a round", () => {
  const fresh = restore(null, day, 3)
  for (const raw of ["{", "null", "[]", "x".repeat(22001), '{"version":0}']) {
    assert.deepEqual(restore(raw, day, 3), fresh)
  }
  for (const moves of ["A", "A#", "ZZ", "AsAs", "As".repeat(10001), {}, -1]) {
    const data = { version: 1, mode: "daily", seed: 777, moves, best: -100, day, dailyMoves: moves,
      dailyBest: 1.3, hints: 8, score: 10000, grid: [5] }
    assert.deepEqual(restore(JSON.stringify(data), day, 3), fresh)
  }
})
