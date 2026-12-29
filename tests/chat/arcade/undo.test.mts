import assert from "node:assert/strict"
import test from "node:test"
import * as poles from "../../../components/arcade/games/poles/progress.ts"
import { expressBook as express } from "../../../components/arcade/games/express/progress.ts"
import { postBook as post } from "../../../components/arcade/games/post/progress.ts"
import * as reef from "../../../components/arcade/games/reef/engine.ts"
import * as merge from "../../../components/arcade/games/merge/reactor.ts"
import { makeLine, replay as train } from "../../../components/arcade/games/express/rail.ts"
import { makeSky, replay as flight } from "../../../components/arcade/games/post/sky.ts"

type ExpressProgress = ReturnType<typeof express.initial>
type PostProgress = ReturnType<typeof post.initial>

test("Poles: only the last successful step, no second undo on reload or after winning", () => {
  const start: poles.PolesProgress = { level: 0, path: "", best: [] }
  assert.equal(poles.undoLast(start), start)
  const before = poles.move(start, 2)
  const after = poles.move(before, 1)
  const back = poles.restore(JSON.stringify(poles.undoLast(after)))
  assert.equal(back.path, before.path)
  assert.equal(poles.undoLast(back), back)
  assert.deepEqual(poles.move(back, 1), after)
  const won = [2,1,2,1,2].reduce<poles.PolesProgress>((p, d) => poles.move(p, d as 1 | 2), start)
  assert.deepEqual(won.best, ["21212"])
  assert.equal(poles.undoLast(won), won)
})

test("Express: undo restores fuel, passengers and fare, without touching records", () => {
  const line = makeLine(1)
  const record = [0,1,0,0,1,0] as ExpressProgress["moves"]
  const p: ExpressProgress = { ...express.initial(), records: [record], moves: [0,1] }
  const back = express.restore(JSON.stringify(express.undoLast(p)))
  assert.deepEqual(train(line, back.moves), train(line, [0]))
  assert.equal(train(line, back.moves)?.score, 110)
  assert.deepEqual(back.records, [record])
  assert.equal(express.undoLast(back), back)
  for (const moves of [[], record, [1,1,1,1,1,1]] as ExpressProgress["moves"][]) {
    const round = { ...p, moves }
    assert.equal(express.undoLast(round), round)
  }
})

test("Post: gold, turbo, streak and score follow the restored flight exactly", () => {
  const sky = makeSky(1)
  const record = [2,0,0,1,2,1,1,0,2] as PostProgress["moves"]
  const p: PostProgress = { ...post.initial(), records: [record], moves: [2,0] }
  const back = post.restore(JSON.stringify(post.undoLast(p)))
  assert.deepEqual(flight(sky, back.moves), flight(sky, [2]))
  assert.equal(flight(sky, back.moves)?.score, 165)
  assert.deepEqual(back.records, [record])
  assert.equal(post.undoLast(back), back)
  for (const moves of [[], record, Array(14).fill(1)]) {
    const round = { ...p, moves }
    assert.equal(post.undoLast(round), round)
  }
})

test("Reef: recover the tray and chest, validate old logs, never duplicate a reward", () => {
  const placement = { slot: 0, rotation: 0, at: 24 }
  const after = { ...reef.start(), moves: [placement], slot: 1 }
  const prev = { slot: 0, turns: [0,2,3] }
  const data = reef.restore(JSON.stringify({ ...after, previous: prev }))
  const back = reef.undoLast(data)
  assert.deepEqual(back.turns, prev.turns)
  assert.equal(back.slot, prev.slot)
  assert.deepEqual(reef.replay(1, back.moves), reef.replay(1, [])!)
  assert.equal(reef.replay(1, [...back.moves, placement])?.score, 365)
  assert.equal(reef.undoLast(after).slot, 0)
  const mixed: reef.ReefLog = { ...after, moves: [placement, "mix"], previous: { slot: 1, turns: [0,1,0] } }
  const beforeMix = reef.restore(JSON.stringify(reef.undoLast(mixed)))
  assert.deepEqual(reef.replay(1, beforeMix.moves), reef.replay(1, after.moves))
  assert.equal(reef.undoLast(beforeMix), beforeMix)
  const bad = reef.restore(JSON.stringify({ ...after, previous: { slot: 9, turns: [-1,0,0] } }))
  assert.deepEqual(bad, after)
  const log = reef.start()
  let state = reef.replay(1, [])!
  while (!state.end) {
    const move = reef.hint(state)!
    log.moves.push(move)
    state = reef.play(state, move)!
  }
  assert.equal(state.end, "won")
  assert.equal(reef.undoLast(log), log)
})

test("Merge: restore the previous record and seed on undo, including across reload", () => {
  for (const best of [0, 1, 1000]) {
    const start = merge.newRun(1, best, 123)
    const moved = merge.advance(start, "up")
    assert.ok(moved.state.score > 1)
    const back = merge.advance(merge.restore(merge.encode(moved)), "undo")
    assert.equal(back.best, best)
    assert.deepEqual(back.state.grid, start.state.grid)
    assert.equal(back.state.seed, start.state.seed)
    assert.equal(back.state.turns, start.state.turns)
    assert.deepEqual(merge.restore(merge.encode(back)), back)
    const redo = merge.advance(back, "up")
    assert.equal(redo.state.score, moved.state.score)
    assert.deepEqual(redo.state.grid, moved.state.grid)
    assert.equal(merge.advance(redo, "undo"), redo)
    const old = JSON.parse(merge.encode(moved))
    delete old.initialBest
    assert.equal(merge.restore(JSON.stringify(old)).best, moved.best)
  }
})
