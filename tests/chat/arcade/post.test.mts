import test from "node:test"
import assert from "node:assert/strict"
import { fly, finished, lanes, levels, makeSky, replay, type PostLane, type PostFlight, type PostSky } from "../../../components/arcade/games/post/sky.ts"
import { postBook } from "../../../components/arcade/games/post/progress.ts"

const launch = (level: number) => replay(makeSky(level), [])!
const { initial, load, restore, save: writeProgress } = postBook

test("post · host port preserves V1 winning route and score", () => {
  const route: PostLane[] = [2,0,0,1,2,1,1,0,2]
  const data = { ...initial(), moves: route, records: [route] }
  let raw: string | null = null
  const port = { read: () => raw, write: (value: string) => { raw = value } }
  assert.deepEqual(load(port), initial())
  assert.equal(raw, null)
  assert.equal(writeProgress(port, data), true)
  assert.equal(raw, JSON.stringify({ version: "post-1", level: 1, moves: route, records: [route] }))
  const restored = load(port)
  assert.deepEqual(restored, data)
  assert.equal(replay(makeSky(1), restored.moves)?.score, 1485)
})

test("post · failed reads start fresh, failed writes report failure without losing session state", () => {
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

const first = makeSky(1)
test("Post · gold, streak, jump, recharge and storm", () => {
  const gold = fly(first, launch(1), 2)!
  assert.equal(gold.score, 165)
  const jump = fly(first, gold, 0)!
  assert.equal(jump.boost, 1)
  assert.equal(jump.score, 280)
  assert.equal(fly(first, { ...gold, boost: 0 }, 0), null)
  const boost = fly(first, { ...gold, boost: 1 }, 2)!
  assert.equal(boost.boost, 2)
  assert.equal(boost.streak, 0)
  assert.equal(boost.delivered, 1)
  assert.equal(fly(first, gold, 2)!.boost, 2)
  const cloud = fly(first, jump, 1)!
  assert.equal(cloud.streak, 0)
  assert.equal(cloud.score, jump.score)
})

test("Post · streak caps at +60, final delivery ends immediately, 14 storms lose", () => {
  const sky: PostSky = { ...first, rows: Array.from({ length: 14 }, () => ["mail","storm","gold"]) }
  const win = replay(sky, Array(9).fill(0))!
  assert.equal(win.score, 900 + 15 + 30 + 45 + 5*60)
  assert.ok(finished(sky, win))
  assert.equal(fly(sky, win, 0), null)
  assert.equal(replay(sky, Array(10).fill(0)), null)
  const loss = replay(sky, Array(14).fill(1))!
  assert.ok(finished(sky, loss) && loss.delivered === 0)
})

test("Post · independently search all stages and reload every winning flight", () => {
  const records: PostLane[][] = []
  for (let level = 1; level <= levels; level++) {
    const sky = makeSky(level)
    assert.deepEqual(sky, makeSky(level))
    const seen = new Map<string, number>()
    const winners: PostFlight[] = []
    function visit(f: PostFlight) {
      if (finished(sky, f)) {
        if (f.delivered === sky.goal) winners.push(f)
        return
      }
      if (sky.goal - f.delivered > sky.rows.length - f.moves.length) return
      const key = [f.moves.length, f.lane, f.streak, f.boost, f.delivered].join("/")
      if ((seen.get(key) ?? -1) >= f.score) return
      seen.set(key, f.score)
      for (const lane of lanes) {
        const next = fly(sky, f, lane)
        if (next) visit(next)
      }
    }
    visit(launch(level))
    const winner = winners.sort((a,b) => b.score - a.score)[0]!
    assert.equal(winner.score, sky.perfect)
    records.push(winner.moves)
    const save = { ...initial(), level, records, moves: winner.moves }
    assert.deepEqual(restore(JSON.stringify(save)), save)
  }
})

test("Post · invalid storage, impossible jumps and unearned levels are ignored", () => {
  const save = { ...initial(), moves: [2,0] }
  assert.deepEqual(restore(JSON.stringify(save)), save)
  for (const changes of [{ moves: [2,0,2,0] }, { moves: ["2"] }, { moves: null },
    { level: 2 }, { version: null }, { records: [[1,2]] }, { moves: Array(15).fill(2) }]) {
    assert.deepEqual(restore(JSON.stringify({ ...save, ...changes })), initial())
  }
  assert.deepEqual(restore("bad"), initial())
})
