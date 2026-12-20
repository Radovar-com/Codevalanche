import assert from "node:assert/strict"
import test from "node:test"
import { changeAgentTurnJournal, readAgentTurnJournal } from "../../app/studio/_components/agentTurnJournalClient.ts"

const turn = {
  id: "run", status: "complete", createdAtMs: 1, updatedAtMs: 2,
  changes: Array.from({ length: 500 }, (_, i) => ({ kind: "modified", path: "data/" + i + ".md" })),
}
const counts = { created: 0, modified: 500, deleted: 0, renamed: 0 }
const read = (id: string, signal?: AbortSignal) => readAgentTurnJournal("project", id, undefined, signal, "summary")

test("coalesce simultaneous reads, cap active requests and retain counts only with older engines", async t => {
  let calls = 0, peak = 0, active = 0
  t.mock.method(globalThis, "fetch", async () => {
    calls++
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setImmediate(resolve))
    active--
    return Response.json({ ok: true, turn })
  })
  const results = await Promise.all(Array.from({ length: 60 }, (_, i) => read("history-" + (i % 20))))
  console.log({ calls, peak, retainedBytesPerRow: JSON.stringify(results[0]).length })
  assert.equal(calls, 20)
  assert.ok(peak <= 2)
  assert.deepEqual(results[0]?.counts, counts)
  assert.equal("changes" in results[0]!, false)
  assert.ok(JSON.stringify(results[0]).length < 256)
  await read("history-0")
  assert.equal(calls, 20)
})

test("one departing subscriber cannot cancel a shared read, the last one can", async t => {
  const a = new AbortController(), b = new AbortController()
  let calls = 0, aborted = 0
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls++
    return new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => { aborted++; reject(init.signal!.reason) }, { once: true })
    })
  })
  const first = read("shared", a.signal), second = read("shared", b.signal)
  await new Promise(resolve => setImmediate(resolve))
  a.abort()
  await assert.rejects(first, { name: "AbortError" })
  const interrupted = aborted
  b.abort()
  await assert.rejects(second, { name: "AbortError" })
  assert.equal(interrupted, 0)
  assert.equal(aborted, 1)
  assert.equal(calls, 1)
})

test("a stale GET cannot put Undo back after it has already been applied", async t => {
  const gate = Promise.withResolvers<void>()
  let reads = 0
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") return Response.json({ ok: true, turn: { ...turn, status: "undone" } })
    if (++reads === 1) {
      await gate.promise
      return Response.json({ ok: true, turn })
    }
    return Response.json({ ok: true, turn: { ...turn, status: "undone" } })
  })
  const obsolete = read("undo").catch(() => null)
  await new Promise(resolve => setImmediate(resolve))
  const result = await changeAgentTurnJournal("project", "undo", "undo")
  gate.resolve()
  const previous = await obsolete
  assert.ok(result.ok)
  assert.equal((await read("undo"))?.status, "undone")
  assert.notEqual(previous?.status, "complete")
})

test("a summary must be an explicit, well formed reply and never an invented success", async t => {
  let modified = -1
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(new URL(url, "http://local").searchParams.get("view"), "summary")
    return Response.json({ ok: true, summary: { id: "run", status: "active", counts: { ...counts, modified } }, needsRestore: true })
  })
  for (const invalid of [-1, 0.1, 1e20]) {
    modified = invalid
    await assert.rejects(read("validation"))
  }
  modified = 1
  const result = await read("validation")
  assert.equal(result?.needsRestore, true)
  assert.equal(result?.counts.modified, 1)
})

test("cache identities do not collide on a colon between workspace and run", async t => {
  let calls = 0
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, turn: { ...turn, status: ++calls === 1 ? "complete" : "undone" } }))
  await readAgentTurnJournal("a:b", "c", undefined, undefined, "summary")
  assert.equal((await readAgentTurnJournal("a", "b:c", undefined, undefined, "summary"))?.status, "undone")
})
