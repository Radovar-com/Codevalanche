import { test } from "node:test"
import assert from "node:assert/strict"
import { arcadeIds } from "../../../components/arcade/api.ts"
import type { ArcadeTitleId } from "../../../components/arcade/api.ts"
import type { ArcadeAttempt, ArcadeLadder, ArcadeRanks } from "../../../components/arcade/rank.ts"
import { createScoreStore } from "../../../components/arcade/scores/store.ts"

function memory() {
  const values = new Map<string, string>()
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem(key: string, value: string) { values.set(key, value) },
    removeItem(key: string) { values.delete(key) },
  }
}

function controlled<T>() {
  let finish!: (value: T) => void
  const promise = new Promise<T>(resolve => { finish = resolve })
  return { promise, finish }
}

const blank = (): ArcadeRanks => ({ rows: [], me: null })
const result = (score: number) => ({ level: 2, score, won: true })
function service() {
  const events: string[] = []
  const sent: ArcadeAttempt[] = []
  const adapter: ArcadeLadder = {
    async list(id) { events.push("list-" + id); return blank() },
    async submit(attempt) { events.push("post-" + attempt.score); sent.push(attempt) },
    async withdraw() { events.push("withdraw") },
  }
  return { adapter, events, sent }
}

test("all twelve games persist real per-profile records offline, including zero and ties", async () => {
  const local = memory()
  const a = createScoreStore("A", undefined, local)
  for (const [i, id] of arcadeIds.entries()) {
    const scored = result(i)
    a.record(id, scored)
    a.record(id, scored)
    a.record(id, { ...scored, won: false })
  }
  assert.equal(arcadeIds.length, 12)
  const fresh = createScoreStore("A", undefined, local)
  assert.equal(fresh.join(), false)
  assert.equal(fresh.snapshot().online, false)
  const b = createScoreStore("B", undefined, local)
  for (const [i, id] of arcadeIds.entries()) {
    assert.equal(fresh.best(id), i)
    assert.equal(fresh.snapshot().personal[id]?.rounds, 2)
    assert.equal(fresh.snapshot().personal[id]?.wins, 1)
    assert.equal(b.snapshot().personal[id], undefined)
  }
  b.record("golf", result(900))
  assert.equal(fresh.best("golf"), 6)
})

test("explicit opt-in, then successful list, then an improved result are required for an automatic post", async () => {
  const { adapter, events, sent } = service()
  const local = memory()
  const client = createScoreStore("profile", adapter, local)
  client.record("dice", result(200))
  await client.list("dice")
  await client.submit("dice")
  assert.equal(client.join(), true)
  client.record("dice", result(300))
  await client.submit("dice")
  assert.deepEqual(events, [])
  await Promise.all([client.list("dice"), client.list("dice")])
  assert.deepEqual(events, ["list-dice"])
  client.record("dice", result(300))
  client.record("dice", result(1))
  assert.deepEqual(events, ["list-dice"])
  client.record("dice", { ...result(301), mode: "daily", challenge: "2026-12-27", replay: "private input" })
  await client.submit("dice")
  await client.submit("dice")
  assert.deepEqual(events, ["list-dice", "post-301"])
  assert.equal(sent[0].challenge, "2026-12-27")
  assert.equal(sent[0].replay, undefined)
  assert.ok(!JSON.stringify([...local.values.values()]).includes("private input"))
  const restarted = createScoreStore("profile", adapter, local)
  assert.equal(restarted.snapshot().mode, "private")
  assert.equal(restarted.best("dice"), 301)
  restarted.record("dice", result(302))
  await restarted.list("dice")
  await restarted.submit("dice")
  assert.deepEqual(events, ["list-dice", "post-301"])
})

test("manual sharing and retry reuse a stable UUID and never leak arbitrary challenge text", async () => {
  const { adapter, events, sent } = service()
  let failed = false
  adapter.submit = async a => {
    sent.push(a)
    if (!failed) { failed = true; throw new Error("offline") }
  }
  const store = createScoreStore("member", adapter, memory())
  store.record("post", { ...result(42), mode: "daily", challenge: "private value", replay: "private data" })
  store.join()
  await store.list("post")
  assert.equal(sent.length, 0)
  await Promise.all([store.submit("post"), store.submit("post")])
  assert.equal(store.snapshot().uploads.post, "error")
  assert.equal(sent.length, 1)
  await store.submit("post")
  assert.equal(store.snapshot().uploads.post, "sent")
  assert.deepEqual(events, ["list-post"])
  assert.deepEqual(sent[0], sent[1])
  assert.match(sent[0].attemptId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.deepEqual(Object.keys(sent[0]).sort(), ["attemptId", "gameId", "level", "mode", "score", "won"])
})

test("withdrawal waits for an active upload, cancels the queued improvement and cannot revive itself", async () => {
  const { adapter, events } = service()
  const local = memory()
  const started = controlled<void>()
  const gate = controlled<void>()
  adapter.submit = async a => {
    events.push("start-" + a.score)
    started.finish()
    await gate.promise
    events.push("finish-" + a.score)
  }
  const store = createScoreStore("alpha", adapter, local)
  store.join()
  await store.list("memory")
  store.record("memory", result(40))
  await started.promise
  store.record("memory", result(80))
  const one = store.withdraw()
  const two = store.withdraw()
  assert.equal(store.snapshot().mode, "withdrawing")
  assert.equal(store.join(), false)
  assert.deepEqual(store.snapshot().boards, {})
  store.record("memory", result(100))
  gate.finish()
  await Promise.all([one, two])
  assert.deepEqual(events, ["list-memory", "start-40", "finish-40", "withdraw"])
  assert.equal(store.best("memory"), 100)
  assert.equal(store.snapshot().closed, true)
  assert.equal(store.join(), false)
  const reopened = createScoreStore("alpha", adapter, local)
  assert.equal(reopened.snapshot().mode, "private")
  assert.equal(reopened.best("memory"), 100)
  await reopened.list("memory")
  reopened.record("memory", result(101))
  await reopened.submit("memory")
  assert.equal(events.at(-1), "withdraw")
})

test("failed withdrawal is durable, blocks uploads and requires an explicit retry", async () => {
  const { adapter, events } = service()
  const local = memory()
  const first = createScoreStore("alpha", adapter, local)
  first.join()
  await first.list("dice")
  adapter.withdraw = async () => { events.push("error"); throw new Error("down") }
  await first.withdraw()
  assert.equal(first.snapshot().leaving, false)
  const again = createScoreStore("alpha", adapter, local)
  assert.equal(again.snapshot().mode, "withdrawing")
  assert.equal(again.join(), false)
  await again.list("dice")
  again.record("dice", result(87))
  await again.submit("dice")
  assert.deepEqual(events, ["list-dice", "error"])
  adapter.withdraw = async () => { events.push("ok") }
  await again.withdraw()
  assert.equal(again.snapshot().mode, "private")
  assert.equal(again.best("dice"), 87)
  assert.deepEqual(events, ["list-dice", "error", "ok"])
})

test("no unsolicited retry during a list outage and no stale rows after withdrawal", async () => {
  const { adapter, events } = service()
  const gate = controlled<ArcadeRanks>()
  const started = controlled<void>()
  const store = createScoreStore("profile", adapter, memory())
  store.join()
  adapter.list = async () => { events.push("error"); throw new Error("offline") }
  await store.list("poles")
  assert.equal(store.snapshot().boards.poles?.phase, "error")
  store.record("poles", result(765))
  await store.submit("poles")
  assert.deepEqual(events, ["error"])
  adapter.list = async () => { started.finish(); return gate.promise }
  const late = store.list("poles")
  await started.promise
  const gone = store.withdraw()
  gate.finish(blank())
  await Promise.all([gone, late])
  assert.deepEqual(store.snapshot().boards, {})
  assert.deepEqual(events, ["error", "withdraw"])
})

test("a second session cannot reuse consent from another window or post after it withdrew", async () => {
  const { adapter, events } = service()
  const local = memory()
  const a = createScoreStore("shared", adapter, local)
  a.join()
  await a.list("bubbles")
  const b = createScoreStore("shared", adapter, local)
  assert.equal(b.snapshot().mode, "private")
  await b.withdraw()
  a.record("bubbles", result(8))
  await a.submit("bubbles")
  assert.equal(a.snapshot().mode, "private")
  assert.deepEqual(events, ["list-bubbles", "withdraw"])
})

test("unbound, unavailable, corrupted and quota-limited storage all fail closed", async () => {
  const { adapter, events } = service()
  const bad = memory()
  bad.getItem = () => "{broken"
  const noAccess = memory()
  noAccess.getItem = () => { throw new Error("blocked") }
  const limited = memory()
  limited.setItem = () => { throw new Error("quota") }
  for (const store of [
    createScoreStore("", adapter, memory()),
    createScoreStore("member", adapter, bad),
    createScoreStore("member", adapter, noAccess),
    createScoreStore("member", adapter, limited),
  ]) {
    store.record("express", result(8))
    assert.equal(store.join(), false)
    await store.list("express")
    assert.equal(store.best("express"), 8)
    assert.equal(store.snapshot().saved, false)
  }
  assert.deepEqual(events, [])
})

test("reject malformed inputs, leave a higher server record untouched, retire detached callbacks", async () => {
  const { adapter, events } = service()
  const store = createScoreStore("profile", adapter, memory())
  for (const score of [-1, Number.NaN, Infinity, 4.5, 1_000_000_001]) store.record("golf", result(score))
  store.record("golf", { ...result(3), level: -2 })
  store.record("unlisted" as ArcadeTitleId, result(3))
  assert.deepEqual(store.snapshot().personal, {})
  const row = { alias: "Pilot-ccddee001122", score: 100, rank: 1, mine: true, level: 2 }
  adapter.list = async () => ({ rows: [row], me: row })
  store.join()
  await store.list("golf")
  store.record("golf", result(50))
  await store.submit("golf")
  assert.deepEqual(events, [])
  const detach = store.subscribe(() => undefined)
  detach()
  store.record("golf", result(500))
  await store.submit("golf")
  assert.equal(store.best("golf"), 50)
  assert.deepEqual(events, [])
})

test("opt-in after withdrawal cannot resubmit a retired attempt, only a new personal best", async () => {
  const local = memory()
  const { adapter, events, sent } = service()
  const first = createScoreStore("member", adapter, local)
  first.join()
  await first.list("golf")
  first.record("golf", result(62))
  await first.submit("golf")
  await first.withdraw()
  const second = createScoreStore("member", adapter, local)
  assert.equal(second.join(), true)
  await second.list("golf")
  second.record("golf", result(62))
  await second.submit("golf")
  assert.equal(sent.length, 1)
  second.record("golf", result(65))
  await second.submit("golf")
  assert.deepEqual(events, ["list-golf", "post-62", "withdraw", "list-golf", "post-65"])
  assert.notEqual(sent[0].attemptId, sent[1].attemptId)
})

