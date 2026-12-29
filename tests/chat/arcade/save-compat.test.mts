import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { arcadeIds, type ArcadeTitleId } from "../../../components/arcade/api.ts"
import * as bloomProgress from "../../../components/arcade/bloomfall/progress.ts"
import * as bloom from "../../../components/arcade/bloomfall/engine.ts"
import * as bubbles from "../../../components/arcade/games/bubbles/grove.ts"
import * as golf from "../../../components/arcade/games/golf/course.ts"
import * as merge from "../../../components/arcade/games/merge/reactor.ts"
import * as dice from "../../../components/arcade/games/dice/hunt.ts"
import { expressBook as expressProgress } from "../../../components/arcade/games/express/progress.ts"
import * as rail from "../../../components/arcade/games/express/rail.ts"
import { postBook as postProgress } from "../../../components/arcade/games/post/progress.ts"
import * as skyEngine from "../../../components/arcade/games/post/sky.ts"
import * as poles from "../../../components/arcade/games/poles/progress.ts"
import * as memory from "../../../components/arcade/games/memory/logic.ts"
import * as blocksSave from "../../../components/arcade/games/blocks/save.ts"
import * as block from "../../../components/arcade/games/blocks/engine.ts"
import * as reef from "../../../components/arcade/games/reef/engine.ts"
import * as nova from "../../../components/arcade/games/supernova/engine.ts"

// Historical inputs only. Never invoke a current writer to construct the input
// or a hint/solver to choose the next action. Game indices follow each engine.
function fixture(id: ArcadeTitleId) {
  return readFileSync(new URL(`./fixtures/arcade-v1/${id}.json`, import.meta.url), "utf8").trimEnd()
}

const probes: Record<ArcadeTitleId, (raw: string) => void> = {
  bloomfall(raw) {
    const { p: save, issue } = bloomProgress.openBook("v1", { getItem: () => raw, setItem() {} }).read()
    assert.equal(issue, "ok")
    assert.equal(save.current, "2")
    assert.equal(bloomProgress.frontier(save), 2)
    assert.deepEqual(save.settings, { muted: false, music: 36, effects: 64, assist: false })
    assert.deepEqual([save.slots["1"].score, save.slots["1"].stars], [1960, 3])
    const state = bloomProgress.resume(save)
    assert.deepEqual([state.turn, state.moves, state.score, state.energy, state.flies], [2, 6, 380, 15, [15, 31]])
    assert.equal(state.board.map(tile => tile.color).join(""), "3343022412021402402112112031103142332313403142214")
    assert.deepEqual([state.board[32].special, state.board[46].special], ["nova", "column"])
    const turn = bloom.play(bloomProgress.lookup(save.current), state, { type: "swap", a: 23, b: 24 })
    assert.ok(turn)
    const next = turn.state
    assert.deepEqual([next.moves, next.score, next.energy, next.flies], [5, 470, 18, [15]])
    assert.equal(next.board.map(tile => tile.color).join(""), "3343022412121402422112123031103042332303403142214")
  },

  reef(raw) {
    const save = reef.restore(raw)
    assert.deepEqual([save.level, save.best, save.slot, save.turns], [2, [1925], 0, [0, 0, 0]])
    const dive = reef.replay(save.level, save.moves)
    assert.ok(dive)
    assert.deepEqual([dive.used, dive.score, dive.chests, dive.tray, dive.end], [2, 835, [34], [5, -1, -1], null])
    assert.equal(dive.grid.map(n => n === -1 ? "." : n).join(""), "3.3.3.42.....2.......0.0..24..2..241....1310...3.")
    const next = reef.play(dive, { slot: 0, rotation: 1, at: 28 })
    assert.ok(next)
    assert.deepEqual([next.used, next.score, next.tray], [3, 845, [4, 2, 5]])
  },

  dice(raw) {
    const run = dice.restore(raw)
    const s = run.state
    assert.deepEqual([s.expedition, run.best, s.hp, s.rolls, s.phase], [2, 851, 91, 1, "fight"])
    assert.deepEqual(s.held, [false, true, true, true, false])
    assert.deepEqual(s.dice, [2, 4, 6, 4, 2])
    const next = dice.advance(run, "attack").state
    assert.deepEqual([next.hp, next.life, next.points, next.dice], [37, 3, 54, [5, 1, 3, 6, 6]])
  },

  supernova(raw) {
    const save = nova.restore(raw)
    assert.deepEqual([save.level, save.best, save.angle, save.flying], [2, [3200], -46, false])
    const run = nova.replay(save.level, save.angles)
    assert.ok(run)
    assert.deepEqual([run.score, run.left, run.end, run.hp], [2100, 4, null, [0, 1, 1, 0, 1, 0, 0, 0, 0, 1]])
    const next = nova.shoot(run, save.angle)
    assert.ok(next)
    assert.deepEqual([next.score, next.left, next.hp], [2700, 3, [0, 0, 1, 0, 0, 0, 0, 0, 0, 0]])
  },

  merge(raw) {
    const run = merge.restore(raw)
    const s = run.state
    assert.deepEqual([s.level, run.best, s.turns, s.score, s.phase], [2, 524, 18, 76, "playing"])
    assert.deepEqual(s.grid, [4,8,16,2, 8,4,8,8, 4,16,0,2, 2,4,0,0])
    const next = merge.advance(run, "left").state
    assert.deepEqual([next.turns, next.score], [17, 92])
    assert.deepEqual(next.grid, [4,8,16,2, 8,4,16,0, 4,16,2,2, 2,4,0,0])
  },

  express(raw) {
    const save = expressProgress.restore(raw)
    assert.equal(save.level, 2)
    assert.equal(rail.replay(rail.makeLine(1), save.records[0])?.score, 520)
    const line = rail.makeLine(save.level)
    const train = rail.replay(line, save.moves)
    assert.ok(train)
    assert.deepEqual([train.score, train.fuel, train.onboard, train.delivered], [240, 0, [1, 2], 3])
    const next = rail.travel(line.stops, train, 1)
    assert.ok(next)
    assert.deepEqual([next.score, next.fuel, next.onboard, next.delivered], [320, 1, [2, 0], 5])
  },

  golf(raw) {
    const { level, round, best } = golf.restore(raw)
    assert.equal(level, 6)
    // An expanded campaign may append zeroes. It may never drop earlier records.
    assert.deepEqual(best.slice(0, 9), [1950, 1950, 1950, 2150, 2150, 2150, 0, 0, 0])
    assert.deepEqual([round.status, round.star, round.shots.length], ["playing", true, 1])
    assert.ok(Math.abs(round.ball.x - 181.668) < 0.01 && Math.abs(round.ball.y - 196) < 0.01)
    const next = golf.simulate(golf.courses[level], round, { angle: 50, power: 79 }).next
    assert.deepEqual([next.status, next.star, next.shots.length], ["won", true, 2])
  },

  post(raw) {
    const save = postProgress.restore(raw)
    assert.equal(save.level, 2)
    assert.equal(skyEngine.replay(skyEngine.makeSky(1), save.records[0])?.score, 1225)
    const sky = skyEngine.makeSky(save.level)
    const flight = skyEngine.replay(sky, save.moves)
    assert.ok(flight)
    assert.deepEqual([flight.score, flight.lane, flight.delivered, flight.boost], [100, 0, 1, 2])
    const next = skyEngine.fly(sky, flight, 1)
    assert.ok(next)
    assert.deepEqual([next.score, next.lane, next.delivered, next.boost], [200, 1, 2, 2])
  },

  memory(raw) {
    const save = memory.restore(raw, () => 0.9)
    const s = save.round
    assert.deepEqual([s.level, save.best, s.tries, s.score], [1, [1175], 13, 100])
    assert.deepEqual(s.deck, [0,6,9,0,1,6,1,9,5,2,5,2])
    assert.deepEqual([s.matched, s.open], [[0, 3], [1]])
    const next = memory.advance(save, 5).round
    assert.deepEqual([next.score, next.streak, next.matched, next.open], [220, 2, [0, 3, 1, 5], []])
  },

  poles(raw) {
    const save = poles.restore(raw)
    assert.deepEqual([save.level, save.best, save.path], [1, ["21212"], "222"])
    assert.deepEqual(poles.replay(save.level, save.path), { sun: 0, moon: 11, stars: 0 })
    const next = poles.move(save, 2)
    assert.deepEqual(poles.replay(next.level, next.path), { sun: 0, moon: 5, stars: 0 })
  },

  bubbles(raw) {
    const { level, game, best } = bubbles.restore(raw)
    assert.equal(level, 1)
    assert.deepEqual(best.slice(0, 9), [1460, 0, 0, 0, 0, 0, 0, 0, 0])
    assert.deepEqual([game.points, game.combo, game.current, game.next, game.status], [435, 3, 1, 0, "playing"])
    assert.equal(game.board.map(v => v ?? ".").join("").replace(/\.+$/, ""), "00....2000....220..11...11")
    const next = bubbles.play(level, game, [-33, true]).game
    assert.deepEqual([next.points, next.combo, next.status], [670, 4, "playing"])
    assert.equal(next.board.map(v => v ?? ".").join("").replace(/\.+$/, ""), "......200.....220.......11")
  },

  blocks(raw) {
    const save = blocksSave.readGame({ read: () => raw, write() {} }, "2026-12-27", 321)
    assert.deepEqual([save.mode, save.best, save.dailyBest, save.hints, save.solved], ["daily", 500, 370, 1, false])
    assert.equal(save.classic.grid.join(""), "0000000000000000000000000000000000000000500200555")
    assert.equal(save.classic.moves, "AsHmKn")
    assert.ok(save.daily)
    assert.equal(save.daily.grid.join(""), "0000000000000000000000001300001210440444333055553")
    assert.deepEqual([save.daily.moves, save.daily.score], ["ImEXCL", 370])
    const step = block.play(save.daily, { slot: 2, at: 1, angle: 3 })
    assert.ok(step)
    assert.deepEqual([step.next.lines, step.next.score, step.next.moves], [3, 545, "ImEXCLLB"])
  },
}

for (const id of arcadeIds) {
  test(`arcade v1 · ${id} · restore a live round and play the next move`, () => probes[id](fixture(id)))
}

test("arcade v1 · blocks · tomorrow retires only the daily round", () => {
  const save = blocksSave.readGame({ read: () => fixture("blocks"), write() {} }, "2026-12-28", 321)
  assert.deepEqual([save.mode, save.daily, save.dailyBest, save.hints], ["classic", null, 0, 0])
  assert.deepEqual([save.classic.moves, save.classic.score, save.best], ["AsHmKn", 500, 500])
  assert.equal(save.classic.grid.join(""), "0000000000000000000000000000000000000000500200555")
})
