import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test, { type TestContext } from "node:test"
import { createAiConnectionsAuthenticationAction } from "../../app/studio/settings/_components/aiConnectionsAuthenticationAction.ts"
import { createAiConnectionsManagedBrowserActions } from "../../app/studio/settings/_components/aiConnectionsManagedBrowserActions.ts"
import { AiConnectionsOperationOwner } from "../../app/studio/settings/_components/aiConnectionsOperationOwner.ts"
import { createAiConnectionsPendingIntentJournal } from "../../app/studio/settings/_components/aiConnectionsPendingIntentJournal.ts"
import { CodevalancheConnectionInstanceIdSchema } from "../../lib/ai/codevalancheConnectionsContracts.ts"
import { CodevalancheConfiguredConnectionSchema } from "../../lib/ai/codevalancheConfiguredConnections.ts"
import { CodevalancheConfiguredAuthenticationResultSchema } from "../../lib/ai/codevalancheConfiguredAuthenticationContracts.ts"
import { CodevalancheNativeSetupResultSchema, type CodevalancheNativeSetupFlow } from "../../lib/ai/codevalancheNativeSetupContracts.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../../lib/localization/bundles/enSettings.ts"
import { refreshCodevalancheDesktopClaudeAuthStatus } from "../../app/studio/settings/_components/codevalancheDesktopClaudeAuthRefresh.ts"

const id = CodevalancheConnectionInstanceIdSchema.parse("cvconn_11111111-1111-4111-8111-111111111111")
const other = CodevalancheConnectionInstanceIdSchema.parse("cvconn_22222222-2222-4222-8222-222222222222")
const flowId = "11111111-1111-4111-8111-111111111111"
const oldFlowId = "22222222-2222-4222-8222-222222222222"
const requestId = "33333333-3333-4333-8333-333333333333"
const nativeEndpoint = "/api/codevalanche-desktop/connections/native-setup"
const authEndpoint = "/api/codevalanche-desktop/connections/auth-observation"
const rawFailure = "private vendor stderr C:/private/auth.json account@example.test token=fixture"

test("legacy Claude refresh waits for the completed official action snapshot without starting a status poll", async () => {
  const calls: Call[] = []
  let finish!: (response: Response) => void
  const official = new Promise<Response>(resolve => { finish = resolve })
  const verified = { ok: true, installed: true, signedIn: true, verificationState: "verified", executable: null, version: null }
  let settled = false
  const pending = refreshCodevalancheDesktopClaudeAuthStatus({ verify: true, fetchImpl: async (url, init) => {
    calls.push(call(url, init))
    return init?.method === "POST" ? official : Response.json(verified)
  } }).then(value => { settled = true; return value })
  await Promise.resolve()
  assert.equal(settled, false)
  assert.deepEqual(calls.map(value => [value.url, value.method]), [["/api/codevalanche-desktop/claude/auth", "POST"]])
  finish(Response.json(verified))
  assert.deepEqual(await pending, verified)
  assert.equal(calls.length, 1, "the native verification response already contains its completed current observation")
})

test("legacy Claude refresh returns a completed unverified answer without retry bursts and passive reads stay no-store", async () => {
  const unverified = { ok: true, installed: true, signedIn: false, verificationState: "unverified", executable: null, version: null }
  const calls: Call[] = []
  const fetchImpl: typeof fetch = async (url, init) => { calls.push(call(url, init)); return Response.json(unverified) }
  assert.deepEqual(await refreshCodevalancheDesktopClaudeAuthStatus({ verify: true, fetchImpl }), unverified)
  assert.deepEqual(calls.map(value => value.method), ["POST"])
  calls.length = 0
  assert.deepEqual(await refreshCodevalancheDesktopClaudeAuthStatus({ verify: false, fetchImpl }), unverified)
  assert.deepEqual(calls.map(value => [value.method, value.cache]), [["GET", "no-store"]])
})

test("legacy Claude refresh refuses cancellation before dispatch and after a late completed callback", async () => {
  const controller = new AbortController()
  let requests = 0
  controller.abort(new Error("profile operation closed"))
  await assert.rejects(refreshCodevalancheDesktopClaudeAuthStatus({ verify: true, signal: controller.signal,
    fetchImpl: async () => { requests++; return Response.json({ ok: true, signedIn: true }) } }), { name: "AbortError" })
  assert.equal(requests, 0)
  const active = new AbortController()
  let finish!: (response: Response) => void
  const pending = refreshCodevalancheDesktopClaudeAuthStatus({ verify: true, signal: active.signal, fetchImpl: () => new Promise(resolve => { finish = resolve }) })
  active.abort(new Error("profile operation replaced"))
  finish(Response.json({ ok: true, installed: true, signedIn: true, executable: null, version: null }))
  await assert.rejects(pending, { name: "AbortError" })
})

type Call = { url: string; method: string; cache: RequestCache | undefined; body: Record<string, unknown> | null }
const call = (url: RequestInfo | URL, init?: RequestInit): Call => ({ url: String(url), method: init?.method ?? "GET", cache: init?.cache,
  body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null })
const tick = async (t: TestContext) => { t.mock.timers.tick(5_000); await new Promise<void>(resolve => setImmediate(resolve)) }
const nativeReply = (patch: Partial<CodevalancheNativeSetupFlow> = {}) => CodevalancheNativeSetupResultSchema.parse({ ok: true, error: null,
  setup: { flowId, configuredConnectionId: id, source: "claude-primary", state: "waiting", observation: "unknown", execution: "existing_route", canCancel: false, repair: null, error: null, ...patch } })

function claudeEntry() {
  const axis = (state: string) => ({ state, freshness: "current", reason: "owner_observation" })
  return CodevalancheConfiguredConnectionSchema.parse({ kind: "managed_account", connectionId: id, driverId: "anthropic-cli", label: "Claude A", method: "official_login",
    harnessId: "claude-code", profileId: "acct_1a2b3c4d", legacyConnectionId: "a".repeat(32), configurationRevision: null,
    managedConfiguration: { revision: 7, enabledForNewRuns: true }, modelReferences: [], modelSelection: { kind: "agent_default", availability: "unqualified", effectiveModelId: null, reason: "native_default_transport_unqualified" },
    stateVector: { connectionId: id, providerId: "anthropic-cli", configRevision: null, activationId: null, credentialRef: null, runtimeRevision: null, mutationState: "idle", revision: 1,
      observedAt: "2026-10-21T00:00:00.000Z", freshness: "current", configuration: axis("saved"), install: axis("installed"), auth: axis("unknown"), catalog: axis("not_loaded"), probe: axis("untested"), policy: axis("allowed"), role: axis("not_qualified"), credential: { saved: axis("saved"), loaded: axis("unknown") } } })
}
function authenticationReply() {
  return CodevalancheConfiguredAuthenticationResultSchema.parse({ ok: true, connectionId: id, authentication: "verified", error: null,
    verification: { descriptiveVerificationContext: { providerId: "anthropic-cli", connectionId: id, configRevision: null, credentialRef: null, activationId: null,
      storeEpoch: "native-owner", runtimeRevision: "source-generation", policyId: "native-login", policyRevision: 1,
      context: { routeId: "claude-code", methodId: "official_login", environmentId: "desktop", accountId: "opaque-subject-A", selectionId: null, scopeId: "settings" }, authorityGeneration: "auth-authority", observationGeneration: 1 },
      receipt: { state: "verified", facet: "authentication", effects: ["network"], observedAtMs: 1 } } })
}
function fixture(handler: (request: Call) => unknown | Promise<unknown>) {
  const stored = new Map<string, string>()
  const journal = createAiConnectionsPendingIntentJournal("fixture-tenant\0fixture-user", {
    getItem: key => stored.get(key) ?? null, setItem: (key, value) => { stored.set(key, value) }, removeItem: key => { stored.delete(key) },
  })!
  assert.ok(journal)
  const calls: Call[] = []
  let refreshed = 0, authenticated = 0, repaired = 0
  const refresh = async () => { refreshed++; return true }
  const owner = new AiConnectionsOperationOwner(refresh)
  const actions = createAiConnectionsManagedBrowserActions({ owner, journal, refresh,
    onAuthenticationObserved: () => { authenticated++ }, onRepair: () => { repaired++ },
    fetchImpl: async (url, init) => { const request = call(url, init); calls.push(request); const answer = await handler(request); return answer instanceof Response ? answer : Response.json(answer) },
  })
  return { actions, owner, calls, journal, stored, refreshed: () => refreshed, authenticated: () => authenticated, repaired: () => repaired }
}

// The verification endpoint is atomic: its final response already awaits the
// official probe. Pending native setup is a distinct owned-flow readback path.
test("Claude verification awaits its official receipt and pending native observation settles through exact authoritative no-store reads", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const calls: Call[] = []
  let finishProbe!: (answer: Response) => void
  const probe = new Promise<Response>(resolve => { finishProbe = resolve })
  const fetchImpl: typeof fetch = async (url, init) => { calls.push(call(url, init)); return String(url) === authEndpoint ? probe : Response.json({ ok: true }) }
  const owner = new AiConnectionsOperationOwner(async () => (await fetchImpl("/api/codevalanche-desktop/models", { method: "GET", cache: "no-store" })).ok)
  const checking = createAiConnectionsAuthenticationAction(owner, fetchImpl)(claudeEntry())
  assert.equal(owner.read()[0]?.phase, "working", "a browser return cannot fabricate the pending official receipt")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { url: authEndpoint, method: "POST", cache: "no-store", body: { connectionId: id, expectedManagedRevision: 7, intent: "verify" } })
  finishProbe(Response.json(authenticationReply()))
  assert.equal((await checking).state, "completed")
  assert.deepEqual(calls.map(value => [value.url, value.method, value.cache]), [[authEndpoint, "POST", "no-store"], ["/api/codevalanche-desktop/models", "GET", "no-store"]])
  assert.equal(owner.read().length, 0)

  let reads = 0
  const native = fixture(request => request.method === "POST" ? nativeReply() : ++reads === 1 ? nativeReply({ state: "pending" })
    : nativeReply({ state: "observed", observation: "authenticated" }))
  const started = await native.actions.startNativeSetup({ source: "claude-primary", intent: "observe", configuredConnectionId: id })
  assert.equal(started.state, "pending"); assert.equal(native.authenticated(), 0)
  await tick(t)
  assert.equal(native.owner.read().length, 1); assert.equal(native.authenticated(), 0)
  await tick(t)
  assert.equal(native.owner.read().length, 0); assert.equal(native.authenticated(), 1)
  assert.deepEqual(native.calls.map(value => value.method), ["POST", "GET", "GET"])
  assert.equal(native.calls[0]!.body?.intent, "observe")
  for (const read of native.calls.slice(1)) {
    assert.equal(read.cache, "no-store")
    assert.deepEqual(Object.fromEntries(new URL(read.url, "https://fixture.invalid").searchParams), { flowId, configuredConnectionId: id })
  }
  assert.deepEqual(native.journal.read(), [], "only actual observed terminal readback clears the public intent")
})

test("Claude reconciliation never repeats its writer while a stale or sibling detector answer remains pending", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let reads = 0
  const f = fixture(request => request.method === "POST" ? nativeReply({ canCancel: true }) : ++reads === 1
    ? nativeReply({ configuredConnectionId: other, state: "observed", observation: "authenticated" })
    : reads === 2 ? nativeReply({ flowId: oldFlowId, state: "observed", observation: "authenticated" })
      : nativeReply({ observation: "credential_present", canCancel: true }))
  const result = await f.actions.startNativeSetup({ source: "claude-primary", intent: "login", configuredConnectionId: id })
  for (let count = 0; count < 3; count++) await tick(t)
  assert.equal(result.state, "pending")
  assert.equal(f.owner.read()[0]?.connectionId, id)
  assert.equal(f.authenticated(), 0, "neither another UUID, an old flow nor credential presence is authentication")
  assert.deepEqual(f.calls.map(request => request.method), ["POST", "GET", "GET", "GET"])
  assert.equal(f.calls[0]!.body?.action, "start")
  for (const read of f.calls.slice(1)) {
    assert.equal(read.cache, "no-store")
    assert.deepEqual(Object.fromEntries(new URL(read.url, "https://fixture.invalid").searchParams), { flowId, configuredConnectionId: id })
  }
  assert.equal(f.journal.read().length, 1)
})

test("passive Claude recovery is a scoped GET-only lookup and never creates another writer or opens repair navigation", async () => {
  const f = fixture(() => nativeReply({ state: "observed", observation: "authenticated" }))
  f.journal.put({ kind: "native-setup", start: { action: "start", requestId, source: "claude-primary", intent: "login", configuredConnectionId: id } })
  const restoring = f.actions.restorePendingIntents()
  assert.equal(f.actions.restorePendingIntents(), restoring, "simultaneous Settings recovery coalesces")
  await restoring
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0], { url: nativeEndpoint + "?" + new URLSearchParams({ requestId, source: "claude-primary", configuredConnectionId: id }), method: "GET", cache: "no-store", body: null })
  assert.equal(f.owner.read().length, 0); assert.equal(f.authenticated(), 1); assert.equal(f.repaired(), 0)
  assert.deepEqual(f.journal.read(), [])
  assert.equal(f.stored.size, 0, "only safe terminal observation consumes the scoped intent")
})

test("non-ok Claude authentication mutations and flow reads fail closed without retaining raw vendor failures", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  for (const reply of [Response.json({ ok: false, message: rawFailure }, { status: 409 }),
    Response.json({ ...authenticationReply(), rawOutput: rawFailure }),
    Response.json({ ok: false, connectionId: id, authentication: "unavailable", verification: null, error: "configured_authentication_unavailable" }, { status: 409 })]) {
    const owner = new AiConnectionsOperationOwner(async () => true)
    const calls: Call[] = []
    const run = createAiConnectionsAuthenticationAction(owner, async (url, init) => { calls.push(call(url, init)); return reply })
    const result = await run(claudeEntry())
    assert.equal(result.state, "failed")
    assert.equal(result.message?.key, "settings.aiConnections.operationFailed")
    assert.equal(calls.length, 1); assert.equal(calls[0]!.method, "POST")
    assert.doesNotMatch(JSON.stringify([result, owner.read()]), /private vendor|C:\/private|account@example|token=fixture|rawOutput/u)
  }
  const read = fixture(request => request.method === "POST" ? nativeReply() : Response.json({ ok: false, message: rawFailure }, { status: 409 }))
  await read.actions.startNativeSetup({ source: "claude-primary", intent: "login", configuredConnectionId: id })
  await tick(t)
  assert.equal(read.owner.read()[0]?.phase, "waiting", "a refused read retains the last known waiting flow without inventing a terminal result")
  assert.equal(read.owner.read()[0]?.message.key, "settings.aiConnections.operationPending")
  assert.equal(read.authenticated(), 0)
  assert.equal(read.owner.read()[0]?.cancel, undefined, "a failed read is not proof of an owned child or a stopped writer")
  assert.deepEqual(read.calls.map(request => request.method), ["POST", "GET"])
  assert.doesNotMatch(JSON.stringify([read.owner.read(), read.journal.read()]), /private vendor|C:\/private|account@example|token=fixture|rawOutput/u)
  const mutation = fixture(() => Response.json({ ok: false, message: rawFailure }, { status: 409 }))
  assert.equal((await mutation.actions.startNativeSetup({ source: "claude-primary", intent: "login", configuredConnectionId: id })).state, "pending", "an unknown start ACK remains owned rather than claim rollback")
  assert.equal(mutation.authenticated(), 0); assert.equal(mutation.calls.length, 1)
  assert.equal(mutation.journal.read().length, 1)
  assert.doesNotMatch(JSON.stringify([mutation.owner.read(), mutation.journal.read()]), /private vendor|C:\/private|account@example|token=fixture|rawOutput/u)
})
