import assert from "node:assert/strict"
import test from "node:test"
import { AiConnectionsOperationOwner } from "../app/studio/settings/_components/aiConnectionsOperationOwner.ts"
import { createAiConnectionsManagedBrowserActions } from "../app/studio/settings/_components/aiConnectionsManagedBrowserActions.ts"
import { createAiConnectionsPendingIntentJournal } from "../app/studio/settings/_components/aiConnectionsPendingIntentJournal.ts"
const connectionId = "cvconn_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const requestId = "11111111-1111-4111-8111-111111111111", flowId = "33333333-3333-4333-8333-333333333333"
const busy = { ok: false, flow: null, error: "connection_login_busy" }
const missing = { ok: false, flow: null, error: "connection_login_not_found" }
const login = (state: "waiting" | "completed") => ({ ok: true, error: null, flow: { flowId, configuredConnectionId: connectionId,
  harnessId: "codex", profileId: "acct_aaaaaaaa", state, canCancel: state === "waiting", error: null } })
function fixture(answers: unknown[]) {
  const storage = new Map<string, string>()
  const journal = createAiConnectionsPendingIntentJournal("fixture\0user", {
    getItem: key => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value) }, removeItem: key => { storage.delete(key) },
  })!
  journal.put({ kind: "login", start: { action: "start", requestId, harnessId: "codex" } })
  const calls: string[] = [], owner = new AiConnectionsOperationOwner(async () => true)
  const actor = createAiConnectionsManagedBrowserActions({ owner, journal, refresh: async () => true, fetchImpl: async (url, init) => {
    assert.equal(init?.method, "GET", "recovery must never launch or replay a writer")
    calls.push(String(url)); const answer = answers.shift()
    assert.notEqual(answer, undefined, "no unowned extra request")
    return Response.json(answer, { status: (answer as { ok?: boolean }).ok ? 200 : 409 })
  } })
  return { actor, owner, journal, calls }
}
async function tick(t: test.TestContext) { t.mock.timers.tick(5_000); await new Promise<void>(resolve => setImmediate(resolve)) }

test("a restored reserved request follows exact read-only request recovery until its known flow completes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const f = fixture([busy, login("waiting"), login("completed")])
  await f.actor.restorePendingIntents()
  assert.equal(f.owner.read()[0]?.phase, "pending"); assert.equal(f.owner.read()[0]?.cancel, undefined)
  await tick(t)
  assert.equal(f.calls.length, 2, "the server reservation can publish its identity after the first GET")
  assert.equal(f.owner.read()[0]?.connectionId, connectionId); assert.equal(f.owner.read()[0]?.phase, "waiting")
  assert.ok(f.owner.read()[0]?.cancel)
  await tick(t)
  assert.equal(f.calls.length, 3); assert.equal(f.owner.read().length, 0); assert.deepEqual(f.journal.read(), [])
  const query = (at: number) => Object.fromEntries(new URL(f.calls[at]!, "https://fixture.invalid").searchParams)
  assert.deepEqual(query(0), { requestId, harnessId: "codex" }); assert.deepEqual(query(1), query(0))
  assert.deepEqual(query(2), { flowId, configuredConnectionId: connectionId })
})

test("malformed recovery withdraws automatic observation but retains the immutable manual retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const f = fixture([busy, { ...busy, authUrl: "https://private.invalid" }])
  await f.actor.restorePendingIntents(); await tick(t)
  assert.equal(f.calls.length, 2)
  assert.equal(f.owner.read()[0]?.phase, "pending"); assert.equal(f.owner.read()[0]?.cancel, undefined)
  assert.ok(f.owner.read()[0]?.retry); assert.equal(f.journal.read()[0]?.start.requestId, requestId)
  await tick(t); assert.equal(f.calls.length, 2, "a malformed receipt is not a live reservation")
  assert.equal(JSON.stringify(f.owner.read()).includes("private.invalid"), false)
})

// The server's own not-found answer proves the reservation is gone and nothing is left to own.
// The sign-in ends as failed and its marker is cleared, instead of staying pending for ever.
test("a reservation the server no longer knows ends as failed, clears its marker and is not asked for again", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const f = fixture([busy, missing])
  await f.actor.restorePendingIntents()
  assert.equal(f.owner.read()[0]?.phase, "pending"); assert.equal(f.journal.read().length, 1)
  await tick(t)
  assert.equal(f.calls.length, 2)
  assert.equal(f.owner.read()[0]?.phase, "failed"); assert.equal(f.owner.read()[0]?.cancel, undefined)
  assert.ok(f.owner.read()[0]?.message, "the person reads that it failed")
  assert.deepEqual(f.journal.read(), [])
  await tick(t); assert.equal(f.calls.length, 2, "an absent receipt is not a live reservation")
})
