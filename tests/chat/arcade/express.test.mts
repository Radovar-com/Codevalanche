import test from "node:test"
import assert from "node:assert/strict"
import { finished, levels, makeLine, replay, travel, type RailTrack, type Train } from "../../../components/arcade/games/express/rail.ts"
import { expressBook } from "../../../components/arcade/games/express/progress.ts"

const depart = () => replay(makeLine(1), [])!
const { initial, load, restore, save: writeProgress } = expressBook

test("express · host port preserves V1 winning route and score", () => {
  const route: RailTrack[] = [0,1,0,0,1,0]
  const data = { ...initial(), moves: route, records: [route] }
  let raw: string | null = null
  const port = { read: () => raw, write: (value: string) => { raw = value } }
  assert.deepEqual(load(port), initial())
  assert.equal(raw, null)
  assert.equal(writeProgress(port, data), true)
  assert.equal(raw, JSON.stringify({ version: "express-1", level: 1, moves: route, records: [route] }))
  const restored = load(port)
  assert.deepEqual(restored, data)
  assert.equal(replay(makeLine(1), restored.moves)?.score, 580)
})

test("express · failed reads start fresh, failed writes report failure without losing session state", () => {
  const port = {
    read(): never { throw new Error("unavailable") },
    write(): never { throw new Error("full") },
  }
  const data = load(port)
  assert.deepEqual(data, initial())
  data.moves.push(0)
  assert.equal(writeProgress(port, data), false)
  assert.deepEqual(data.moves, [0])
})

const first = makeLine(1)

test("Express · drop before boarding, triple fare and limited carriage", () => {
  const peak = travel(first.stops, depart(), 0)!
  assert.deepEqual(peak.onboard, [0,3])
  assert.equal(peak.delivered, 2)
  assert.equal(peak.fuel, 2)
  assert.equal(peak.score, 110)
  const valley = travel(first.stops, peak, 1)!
  assert.deepEqual(valley.onboard, [1,1])
  assert.equal(valley.fuel, 3)
  assert.equal(valley.score, 260)
  assert.deepEqual(travel(first.stops, peak, 0)!.onboard, [0,3])
})

test("Express · fuel, missed quotas and hard stops", () => {
  assert.equal(replay(first, [0,0,0,0]), null)
  assert.equal(replay(first, [1])!.fuel, 3)
  assert.equal(replay(first, [0,0,0,1])!.fuel, 1)
  assert.equal(replay(first, [1,2]), null)
  const steep = makeLine(4).stops.find(s => s.cost === 2)!
  assert.equal(travel([steep], { ...depart(), fuel: 1 }, 0), null)
  const loss = replay(first, [1,1,1,1,1,1])!
  assert.ok(finished(first, loss) && loss.delivered < first.goal)
  assert.equal(travel(first.stops, loss, 1), null)
})

test("Express · every level has a reachable perfect score and recoverable record", () => {
  const records: RailTrack[][] = []
  for (let level = 1; level <= levels; level++) {
    const line = makeLine(level)
    assert.deepEqual(line, makeLine(level))
    let runs = [depart()]
    for (const _ of line.stops) {
      const next: Train[] = []
      for (const train of runs) {
        for (const track of [0,1] as const) {
          const t = travel(line.stops, train, track)
          if (!t) continue
          assert.ok(t.fuel >= 0 && t.fuel <= 3)
          assert.ok(t.onboard[0] + t.onboard[1] <= 3)
          next.push(t)
        }
      }
      runs = next
    }
    const winner = runs.filter(r => r.delivered >= line.goal).sort((a,b) => b.score - a.score)[0]!
    assert.equal(winner.score, line.perfect)
    records.push(winner.moves)
    const save = { ...initial(), level, records, moves: winner.moves }
    assert.deepEqual(restore(JSON.stringify(save)), save)
  }
})

test("Express · reject corrupt, impossible and forged saves", () => {
  const save = { ...initial(), moves: [0,1] }
  assert.deepEqual(restore(JSON.stringify(save)), save)
  for (const changes of [{ version: 5 }, { moves: [0,0,0,0] }, { level: 2 },
    { records: [[1,1,1,1,1,1]] }, { moves: [true] }, { moves: Array(50).fill(1) }]) {
    assert.deepEqual(restore(JSON.stringify({ ...save, ...changes })), initial())
  }
  assert.deepEqual(restore("{"), initial())
})
