import assert from "node:assert/strict"
import test from "node:test"
import { advance, frontier, openBook, openRound, totalStars } from "../../../components/arcade/bloomfall/progress.ts"
import { CELL_COUNT, CHARGE } from "../../../components/arcade/bloomfall/contract.ts"
import type { BloomAction, BloomLevel } from "../../../components/arcade/bloomfall/contract.ts"
import { createGame, hint, play, status } from "../../../components/arcade/bloomfall/engine.ts"
import { dailyLevel, dailyNameEn, levels, starsFor } from "../../../components/arcade/bloomfall/campaign.ts"

const cleared = (p: ReturnType<typeof openRound>) => levels.filter(level => p.slots[level.id]?.stars).length

// Recorded routes are deliberately test-only. a:b exchanges two slots, @n activates Ninja.
// Starting on Monday 2026-09-21 covers all eight orientations in calendar order.
const campaignRoutes = [
  "9:16 18:19 @25", // 1
  "32:33 18:19 23:24 9:16", // 2
  "16:23 8:15 11:18 32:39 31:38", // 3
  "25:32 16:23 38:45 21:22 31:38", // 4
  "17:24 20:27 7:8 37:38 @22", // 5
  "12:19 15:16 22:29 @29", // 6
  "22:23 8:15 9:16 39:40 38:45 @10", // 7
  "24:31 12:19 40:47 10:17 11:12 @22", // 8
  "23:30 31:32 32:39 34:41 @16", // 9
  "5:6 8:9 26:27 27:34 30:37 @3", // 10
  "29:30 19:20 12:13 8:9 15:22 @37", // 11
  "2:9 16:23 @40 29:30 11:18 @23", // 12
  "24:31 19:26 16:23 13:20 @42", // 13
  "17:18 38:39 @24", // 14
  "25:26 35:36 33:40 26:27 @44 8:9 35:36", // 15
  "40:41 26:33 24:25 19:26 @43 38:45", // 16
  "24:31 2:9 9:10 @15", // 17
  "28:29 8:15 3:10 3:10", // 18
  "18:19 16:23 @37 @31 40:47 12:13", // 19
  "40:47 36:43 18:25 @19 22:23 @41", // 20
  "46:47 33:34 6:13 7:8 21:28 @28 37:44", // 21
  "23:24 2:9 22:23 @40 17:24 30:31 @40", // 22
  "3:10 10:17 5:12 32:33 @38 16:17 23:30 @13", // 23
  "45:46 3:10 38:39 29:30 @46 18:19 15:16 22:29 29:36 @22 @39", // 24
  "26:33 5:6 15:16 30:31 @16 25:26 26:33 @39", // 25
  "1:2 26:33 3:10 23:24 @18 30:37 23:30 @45", // 26
  "27:34 30:31 31:38 @34", // 27
  "20:27 24:25 14:15 @3 12:19 12:13 @25", // 28
  "32:33 15:16 @2 14:21 15:16 @18 17:24", // 29
  "23:24 15:16 35:36 40:41 @8 30:31 30:37 31:38 @26", // 30
  "47:48 9:10 36:37 2:9 @22 24:25 24:25 30:37 @18 3:10 10:11", // 31
  "17:18 9:16 23:24 16:17 @39 10:17 36:43 @22 34:41 23:24 41:48 @18", // 32
  "26:33 41:48 33:34 9:16 @27 @47 16:23", // 33
  "35:42 1:8 37:44 @6 31:32 11:18 @30 32:33 @26", // 34
  "1:2 3:10 25:26 18:25 @4 23:30 @9 @38", // 35
  "9:10 15:16 2:9 3:4 @33 18:19 @47 26:33 16:23 40:41 38:45", // 36
  "39:46 17:24 30:31 @41 21:22 23:30 0:1 @46 30:37 37:44 @2 8:9 26:27 3:10", // 37
  "9:16 17:18 24:25 @28 @38 18:19 @27", // 38
  "17:24 9:10 25:26 26:33 @1 24:31 @24 29:30 42:43 @34 30:37", // 39
  "24:31 17:18 28:29 @17 1:8 @9 40:41 18:25 20:27 @25 22:23 0:1", // 40
]
const dailyRoutes = [
  // Week 1
  "36:43 16:23 24:25 26:27 31:38 @43 5:12 11:18",
  "36:37 18:19 17:18 9:16 @16 33:34 @20",
  "23:30 25:32 @31 8:15 21:22 @36",
  "12:19 3:10 30:37 @30 25:26 @40",
  "31:32 43:44 @12 7:8 41:48 26:27 27:34 10:17 @23",
  "31:32 23:30 0:1 35:36 @38 37:44 @28 26:27",
  "27:34 22:29 39:46 4:11 @36 9:10 39:46 @5",
  // Week 2
  "11:12 11:12 @22 7:14 29:30 26:33 39:46 36:37",
  "39:40 21:22 10:11 23:30 4:5 @45 14:15 36:43",
  "18:25 19:26 24:31 29:36 25:26 @24 0:1 @31",
  "30:31 @32 11:18 @46",
  "29:30 2:3 11:18 42:43 12:19 @39 32:33 37:38 @46 @22",
  "18:19 15:22 19:20 @2 26:27 12:13 4:11 1:8 @46",
  "19:20 15:22 28:35 @38 9:10 23:24 33:40 15:16 @37",
  // Week 3
  "47:48 39:40 28:29 12:19 5:6 15:22 @10 32:39",
  "26:33 31:32 17:18 @10 32:39 11:18 16:23 8:15 @32",
  "12:19 27:34 @25 19:26 39:46 @39",
  "25:32 16:23 30:31 @2 26:27 40:41 @23",
  "10:17 9:10 @22 19:20 39:46 @2 1:2 4:11 1:8",
  "2:9 33:34 5:12 @42 15:22 25:32 @39 3:4",
  "19:20 5:12 44:45 23:24 @8 18:19 5:12 7:8",
  // Week 4
  "3:10 2:9 38:45 38:39 @23 35:36 39:46",
  "8:9 40:47 @38 25:26 24:25 @38",
  "26:27 32:33 15:16 @30 18:25 36:37 @36",
  "2:9 7:8 7:14 22:29 @41 33:40 9:16 16:23",
  "32:33 8:15 37:38 30:31 @38 38:39",
  "30:37 26:33 14:15 15:22 @7 29:36 24:25 @42",
  "25:26 2:3 9:16 36:43 29:30 @22",
  // Week 5
  "29:30 2:9 16:17 @40 33:40 30:31",
  "2:9 9:10 41:48 12:19 21:28 @29 38:39 31:32 @25",
  "16:23 17:24 @40 11:18 33:40 31:32 @44",
  "22:23 30:37 @21 27:34 4:11 2:9 30:37 23:30 @6",
  "30:37 32:33 8:9 3:10 @29 35:36 31:38 32:33 @0",
  "34:41 5:6 31:32 25:32 @10 25:32 @46 29:30 16:17 @14",
  "15:22 9:10 26:33 25:32 18:19 24:31 @38 22:29",
  // Week 6
  "4:11 32:39 9:10 8:9 @25 26:33 39:46 37:44",
  "4:11 26:27 26:33 30:31 8:15 @46",
  "16:23 31:32 29:30 32:39 31:38 @25 3:10",
  "25:32 21:22 11:18 35:42 @3 2:3 39:46 39:46 @29",
  "8:9 11:12 32:39 @2 0:7 @17",
  "6:13 16:17 23:30 @5 16:17 22:23 @46 38:45 5:12",
  "29:30 30:31 43:44 16:17 @26 39:46 26:33 33:34 @5",
  // Week 7
  "1:8 15:16 19:20 @32 38:39 @47",
  "24:25 39:46 0:1 15:22 @6 10:11 17:18 @28",
  "11:18 34:41 2:9 36:37 @26 4:11",
  "15:22 23:30 15:16 @4 16:23 36:37 @40",
  "25:26 9:16 16:17 5:12 24:25 25:32 @34 5:12 @35",
  "12:13 21:22 29:30 @38 10:11 24:31 24:31 @43",
  "25:32 5:6 11:18 @32 17:24 33:34 25:26 @22",
  // Week 8
  "44:45 11:12 19:20 38:39 @15 21:22 33:40 15:22",
  "0:1 25:32 16:17 @31 31:38 @18 1:8 9:10",
  "16:17 10:11 24:25 @33 33:34 25:32 12:19 @40",
  "22:23 9:10 18:19 @42 17:24 24:31 37:44 37:38 @24",
  "3:4 16:23 26:27 30:31 32:33 45:46 @24 16:17 @6",
  "30:31 32:33 @43 10:17 2:3 14:15 17:24 @31 8:15",
  "31:38 31:38 @22 35:42 37:38 31:38 @27",
]

function day(index: number) {
  return new Date(Date.UTC(2026, 8, 21 + index)).toISOString().slice(0, 10)
}

function validate(level: BloomLevel) {
  assert.ok(level.name.trim())
  assert.ok(level.moves >= level.par + 2 && level.par > 0)
  assert.ok(level.flies.length || level.ice.length || level.collect)
  const positions = [...level.flies, ...level.ice]
  assert.equal(new Set(positions).size, positions.length)
  assert.ok(positions.every(i => Number.isInteger(i) && i >= 0 && i < CELL_COUNT))
  if (level.collect) {
    const { color, count } = level.collect
    assert.ok(Number.isInteger(color) && color >= 0 && color < 5)
    assert.ok(Number.isInteger(count) && count > 0)
  }
  const state = createGame(level)
  assert.equal(status(state), "playing")
  assert.equal(starsFor(level, state), 0)
  assert.ok(hint(level, state))
}

function action(token: string): BloomAction {
  if (token.startsWith("@")) return { type: "power", at: Number(token.slice(1)) }
  const [a, b] = token.split(":").map(Number)
  return { type: "swap", a: a!, b: b! }
}

function verifyRoute(level: BloomLevel, route: string) {
  const snapshot = structuredClone(level)
  let state = createGame(level)
  for (const token of route.split(" ")) {
    assert.equal(status(state), "playing", level.name)
    const result = play(level, state, action(token))
    assert.ok(result, level.name + " " + token)
    state = JSON.parse(JSON.stringify(result.state))
  }
  assert.equal(status(state), "won", level.name)
  assert.equal(starsFor(level, state), 3, level.name)
  assert.deepEqual(level, snapshot)
  return state
}

test("all 40 boards have distinct identities and names", () => {
  assert.equal(levels.length, 40)
  for (const [i, level] of levels.entries()) {
    assert.equal(level.id, i + 1)
    validate(level)
  }
  assert.equal(new Set(levels.map(l => l.name)).size, levels.length)
})

test("opening hint yields four cascades and two rescues from either drag direction", () => {
  const level = levels[0]!
  const start = createGame(level)
  const first = hint(level, start)
  assert.ok(first?.type === "swap")
  for (const move of [first, { ...first, a: first.b, b: first.a }]) {
    const opening = play(level, start, move)
    assert.ok(opening)
    assert.equal(opening.waves.length, 4)
    assert.equal(opening.waves.flatMap(w => w.released).length, 2)
    assert.equal(opening.state.energy, 16)
    const followup = hint(level, opening.state)
    assert.ok(followup)
    const ready = play(level, opening.state, followup)
    assert.ok(ready)
    assert.equal(ready.state.energy, CHARGE)
    const specials = ready.state.board.flatMap((p, at) => p.special === "none" ? [] : [at])
    assert.equal(specials.length, 3)
    for (const at of specials) {
      const finish = play(level, ready.state, { type: "power", at })
      assert.ok(finish)
      assert.equal(finish.state.moves, ready.state.moves)
      assert.equal(starsFor(level, finish.state), 3)
    }
  }
})

test("every campaign map supports three stars, including restored checkpoints", () => {
  assert.equal(campaignRoutes.length, levels.length)
  for (const [index, level] of levels.entries()) verifyRoute(level, campaignRoutes[index]!)
})

test("the entire daily rotation has 56 distinct boards with three-star replays", () => {
  assert.equal(dailyRoutes.length, 56)
  const seeds = new Set(levels.map(l => l.seed))
  for (const [i, route] of dailyRoutes.entries()) {
    const level = dailyLevel(day(i))
    assert.equal(level.id, 0)
    assert.ok(dailyNameEn(day(i)).trim())
    assert.equal(dailyNameEn(day(i)), dailyNameEn(day(i + 56)))
    assert.deepEqual(level, dailyLevel(day(i + 56)))
    assert.notEqual(level.flies, dailyLevel(day(i)).flies)
    validate(level)
    verifyRoute(level, route)
    seeds.add(level.seed)
  }
  assert.equal(seeds.size, levels.length + dailyRoutes.length)
})

test("daily calendar is strict, including leap days and dates before 1970", () => {
  for (const input of ["", "2026-12-27T00:00:00Z", "2026-02-29", "2026-09-31", "2026-1-01", "2027-13-01"]) {
    assert.throws(() => dailyLevel(input), { name: "ArcadeError" })
    assert.throws(() => dailyNameEn(input), { name: "ArcadeError" })
  }
  for (const valid of ["1969-12-01", "2028-02-29", "2026-12-31", "2027-01-01"]) validate(dailyLevel(valid))
})

test("star thresholds count paid moves only, including a win on the last move", () => {
  for (const [i, level] of levels.entries()) {
    const won = verifyRoute(level, campaignRoutes[i]!)
    const midpoint = Math.floor((level.moves + level.par) / 2)
    for (let used = 1; used <= level.moves; used++) {
      const stepped = { ...won, moves: level.moves - used }
      const stars = used <= level.par ? 3 : used <= midpoint ? 2 : 1
      assert.equal(starsFor(level, stepped), stars)
      assert.equal(starsFor(level, { ...stepped, left: 1 }), 0)
    }
  }
})

test("a profile can save, close and resume after every action, from level 1 to 120 stars", () => {
  let slot: string | null = null
  const port = {
    getItem: () => slot,
    setItem: (_key: string, value: string) => { slot = value },
  }
  let book = openBook("campaign-test", port)
  let { p } = book.read()
  for (const [index, level] of levels.entries()) {
    const key = String(level.id)
    assert.equal(frontier(p), level.id)
    p = openRound(p, key, true)
    assert.equal(p.current, key)
    let state = createGame(level)
    for (const token of campaignRoutes[index]!.split(" ")) {
      const move = action(token)
      const turn = play(level, state, move)
      assert.ok(turn)
      state = turn.state
      p = advance(p, move, state, level)
      assert.equal(book.write(p), "ok")
      book = openBook("campaign-test", port)
      const resumed = book.read()
      assert.equal(resumed.issue, "ok")
      assert.deepEqual(resumed.state, state)
      p = resumed.p
    }
    assert.equal(cleared(p), level.id)
    assert.equal(totalStars(p), level.id * 3)
  }
  assert.equal(totalStars(p), 120)
  // Daily records never unlock levels or inflate the campaign total.
  for (const [index, route] of dailyRoutes.entries()) {
    const key = day(index)
    const level = dailyLevel(key)
    p = openRound(p, key, true)
    let state = createGame(level)
    for (const token of route.split(" ")) {
      const move = action(token)
      const turn = play(level, state, move)
      assert.ok(turn)
      state = turn.state
      p = advance(p, move, state, level)
    }
    assert.equal(book.write(p), "ok")
    const resumed = book.read()
    assert.equal(resumed.issue, "ok")
    assert.equal(resumed.p.current, key)
    assert.deepEqual(resumed.state, state)
    assert.equal(totalStars(resumed.p), 120)
    assert.equal(resumed.p.slots[key]?.stars, 3)
    p = resumed.p
  }
  assert.equal(Object.keys(p.slots).length, 40 + 14)
  assert.equal(cleared(p), 40)
})
