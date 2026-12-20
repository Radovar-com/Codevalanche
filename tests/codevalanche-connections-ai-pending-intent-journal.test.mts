import "./_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { AiConnectionsOperationOwner } from "../app/studio/settings/_components/aiConnectionsOperationOwner.ts"
import { createAiConnectionsManagedBrowserActions } from "../app/studio/settings/_components/aiConnectionsManagedBrowserActions.ts"
const moduleName = "../app/studio/settings/_components/aiConnectionsPendingIntentJournal.ts"
const journalModule = await import(moduleName).catch(() => null)
const requestId = "11111111-1111-4111-8111-111111111111", nextId = "22222222-2222-4222-8222-222222222222"
const configuredConnectionId = "cvconn_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", flowId = "33333333-3333-4333-8333-333333333333"
const start = { action: "start", requestId, harnessId: "codex", alias: "Work" } as const
const login = (patch: Record<string, unknown> = {}) => ({ ok: true, error: null, flow: { flowId, configuredConnectionId,
  profileId: "acct_aaaaaaaa", harnessId: "codex", state: "waiting", canCancel: true, error: null, ...patch } })
function storage() {
  const values = new Map<string, string>()
  return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
}
function journal(profileKey: string | null, store: ReturnType<typeof storage>) {
  assert.equal(typeof journalModule?.createAiConnectionsPendingIntentJournal, "function", "scoped durable intent journal must exist")
  return journalModule!.createAiConnectionsPendingIntentJournal(profileKey, store)
}
function browser(intentJournal: any, handler: (url: string, body: any, method: string) => unknown) {
  const calls: { url: string; body: any; method: string }[] = []
  const owner = new AiConnectionsOperationOwner(async () => true)
  const actions = createAiConnectionsManagedBrowserActions({ owner, journal: intentJournal, refresh: async () => true,
    fetchImpl: async (url: any, options: RequestInit = {}) => {
      const body = options.body ? JSON.parse(String(options.body)) : null, method = options.method ?? "GET"
      calls.push({ url: String(url), body, method })
      const value = handler(String(url), body, method)
      return new Response(JSON.stringify(value), { status: 200 })
    } } as never) as any
  return { owner, actions, calls }
}

test("journal is strict, bounded, profile scoped, and never resets malformed or future state", () => {
  const store = storage(), a = journal("tenant\0user-a", store), b = journal("tenant\0user-b", store)
  assert.ok(a); assert.ok(b); assert.equal(journal(null, store), null)
  a.put({ kind: "login", start })
  assert.deepEqual(a.read(), [{ kind: "login", start }]); assert.deepEqual(b.read(), [])
  for (const bad of [{ kind: "api", start }, { kind: "login", start: { ...start, env: { TOKEN: "private" } } },
    { kind: "login", start: { ...start, home: "C:/private" } }, { kind: "login", start: { ...start, secret: "private" } }]) assert.throws(() => a.put(bad))
  assert.doesNotMatch([...store.values.values()].join(""), /TOKEN|private|C:\//u)
  const key = [...store.values.keys()][0]!
  store.values.set(key, JSON.stringify({ schemaVersion: 2, intents: [] }))
  assert.throws(() => a.read()); assert.throws(() => a.put({ kind: "login", start })); assert.equal(JSON.parse(store.values.get(key)!).schemaVersion, 2)
  store.values.set(key, "not-json"); assert.throws(() => a.read()); assert.throws(() => a.remove(requestId)); assert.equal(store.values.get(key), "not-json")
  store.values.set(key, " ".repeat(16 * 1024 + 1)); assert.throws(() => a.read()); assert.throws(() => a.put({ kind: "login", start }))
  store.values.clear()
  a.put({ kind: "login", start }); assert.throws(() => a.put({ kind: "login", start: { ...start, alias: "Changed" } }))
  store.values.clear()
  for (let index = 0; index < 16; index++) a.put({ kind: "login", start: { ...start, requestId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}` } })
  assert.throws(() => a.put({ kind: "login", start: { ...start, requestId: nextId } }))
  assert.equal(a.read().length, 16)
})

test("unknown start ACK survives a new browser owner; restoration GET finds the exact flow without another start", async () => {
  const store = storage(), firstJournal = journal("tenant\0user-a", store)
  const first = browser(firstJournal, () => { throw Error("private URL/token") })
  assert.equal((await first.actions.startManagedLogin({ harnessId: "codex", alias: "Work" })).state, "pending")
  const original = first.calls[0]!.body
  assert.deepEqual(firstJournal.read()[0].start, original)
  const second = browser(journal("tenant\0user-a", store), (_url, _body, method) => { assert.equal(method, "GET"); return login() })
  await second.actions.restorePendingIntents()
  assert.equal(second.calls.length, 1); assert.equal(second.calls[0]!.method, "GET")
  assert.deepEqual(Object.fromEntries(new URL(second.calls[0]!.url, "https://fixture.test").searchParams), { requestId: original.requestId, harnessId: "codex" })
  assert.equal(second.owner.read()[0]!.connectionId, configuredConnectionId); assert.equal(second.owner.read()[0]!.phase, "waiting")
  assert.equal((await second.actions.startManagedLogin({ harnessId: "codex", alias: "Duplicate" })).state, "pending")
  assert.equal(second.calls.length, 1, "fresh Add must reuse the recovered pending owner")
  assert.doesNotMatch(JSON.stringify([second.owner.read(), [...store.values.values()]]), /private|URL|token/u)
})

test("an absent old server request clears its public marker instead of retaining endless pending", async () => {
  const store = storage(), j = journal("tenant\0user-a", store)
  j.put({ kind: "login", start })
  const f = browser(j, (_url, _body, method) => method === "GET" ? { ok: false, flow: null, error: "connection_login_not_found" } : login())
  await f.actions.restorePendingIntents()
  assert.equal(f.calls.length, 1); assert.equal(f.owner.read()[0]!.phase, "failed"); assert.equal(f.owner.read()[0]!.cancel, undefined)
  assert.deepEqual(j.read(), [])
  await f.actions.restorePendingIntents()
  assert.equal(f.calls.length, 1, "one restoration lookup, no automatic writer replay")
  await f.actions.startManagedLogin({ harnessId: "codex", alias: "Work" })
  assert.notEqual(f.calls[1]!.body.requestId, start.requestId); assert.equal(f.calls[1]!.method, "POST")
  assert.equal(f.owner.read()[0]!.connectionId, configuredConnectionId)
})

test("legacy owner-lost pending metadata settles without stopping a live writer or changing profile peers", async () => {
  const store = storage(), a = journal("tenant\0a", store), b = journal("tenant\0b", store)
  const intent = { kind: "login", start: { ...start, configuredConnectionId } } as const
  a.put(intent); b.put(intent)
  const f = browser(a, () => login({ state: "pending", canCancel: false, error: "connection_login_owner_lost" }))
  await f.actions.restorePendingIntents()
  assert.equal(f.owner.read()[0]!.phase, "failed")
  assert.deepEqual(a.read(), []); assert.deepEqual(b.read(), [intent])
  assert.ok(f.calls.every(call => call.method === "GET"))
  const active = journal("tenant\0active", store); active.put(intent)
  const live = browser(active, () => login({ state: "waiting", canCancel: true }))
  await live.actions.restorePendingIntents()
  assert.equal(live.owner.read()[0]!.phase, "waiting"); assert.deepEqual(active.read(), [intent])
})

test("native restore is read only, does not navigate repair, and terminal readback clears only its own profile", async () => {
  const store = storage(), a = journal("tenant\0a", store), b = journal("tenant\0b", store)
  const intent = { kind: "native-setup", start: { action: "start", requestId, source: "gemini-primary", intent: "setup" } }
  a.put(intent); b.put({ kind: "login", start })
  const f = browser(a, (_url, _body, method) => { assert.equal(method, "GET"); return { ok: true, error: null, setup: {
    flowId, configuredConnectionId, source: "gemini-primary", state: "observed", observation: "api_key_configured", execution: "unqualified", canCancel: false, repair: "google_api_setup", error: null } } })
  await f.actions.restorePendingIntents()
  assert.equal(f.calls.length, 1); assert.equal(f.owner.read().length, 0); assert.deepEqual(a.read(), []); assert.equal(b.read().length, 1)
})

test("unavailable or corrupt journal prevents a fresh writer before HTTP; explicit null has no unscoped fallback", async () => {
  const store = storage(), j = journal("tenant\0a", store)
  store.setItem = () => { throw Error("storage denied") }
  for (const candidate of [j, null]) {
    const f = browser(candidate, () => { assert.fail("storage refusal cannot POST") })
    assert.equal((await f.actions.startManagedLogin({ harnessId: "codex" })).state, "failed")
    assert.equal(f.calls.length, 0)
  }
})

test("unknown retry ACK journals the new immutable request before POST and restoration never reads its retired flow", async () => {
  const store = storage(), j = journal("tenant\0a", store)
  const first = browser(j, (_url, body) => { if (body.action === "retry") throw Error("lost retry ACK"); return login() })
  await first.actions.startManagedLogin({ harnessId: "codex" })
  await first.owner.read()[0]!.retry!()
  const retry = first.calls[1]!.body, saved = j.read()[0]
  assert.equal(saved.start.requestId, retry.requestId); assert.equal(saved.start.configuredConnectionId, configuredConnectionId)
  assert.notEqual(saved.start.requestId, first.calls[0]!.body.requestId)
  const second = browser(j, (_url, _body, method) => { assert.equal(method, "GET"); return login({ flowId: nextId, state: "cancelled", canCancel: false }) })
  await second.actions.restorePendingIntents()
  const query = new URL(second.calls[0]!.url, "https://fixture.test").searchParams
  assert.equal(query.get("requestId"), retry.requestId); assert.equal(query.has("flowId"), false)
  assert.deepEqual(j.read(), [])
})

test("a stop request is not journal settlement, while confirmed close cancellation clears the retained intent", async () => {
  const store = storage(), j = journal("tenant\0a", store)
  let stopped = false
  const f = browser(j, (_url, body) => body.action === "cancel" ? login({ state: "pending", canCancel: !stopped,
    error: "connection_login_stop_unconfirmed" }) : login())
  await f.actions.startManagedLogin({ harnessId: "codex" })
  await f.owner.read()[0]!.cancel!()
  assert.equal(j.read().length, 1)
  stopped = true
  const reloaded = browser(j, () => login({ state: "cancelled", canCancel: false }))
  await reloaded.actions.restorePendingIntents()
  assert.deepEqual(j.read(), []); assert.equal(reloaded.owner.read()[0]!.phase, "cancelled")
})

test("restored sibling/foreign flow metadata cannot clear an exact intent or certify cancellation", async () => {
  const store = storage(), j = journal("tenant\0a", store)
  j.put({ kind: "login", start: { ...start, configuredConnectionId } })
  const f = browser(j, () => login({ configuredConnectionId: "cvconn_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", state: "cancelled", canCancel: false }))
  await f.actions.restorePendingIntents()
  assert.equal(j.read().length, 1); assert.equal(f.owner.read()[0]!.phase, "pending"); assert.equal(f.owner.read()[0]!.cancel, undefined)
})
