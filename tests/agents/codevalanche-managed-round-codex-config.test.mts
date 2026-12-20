import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { retainManagedLocalRoundLease, type ManagedLocalRoundLeaseTransport } from "../../lib/desktop/local-models/managedLocalRoundLease.ts"
import { createManagedLocalPreparation } from "../../lib/desktop/local-models/codexCliManagedLocalPreparation.ts"
import { createCodevalancheCodexLocalEngineHome, CODEVALANCHE_CODEX_LOCAL_ENGINE_API_KEY_ENV, CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID } from "../../lib/desktop/local-models/codexCliLocalEngineHome.ts"
import { claimManagedRoundForCodexHome, createManagedRoundCodexOperation, managedRoundCodexThreadParameters } from "../../lib/desktop/local-models/managedLocalRoundCodexConfig.ts"

const binding = { engineGeneration: 3, modelGeneration: 8, planVersion: "a".repeat(64), contextWindowTokens: 32768 }
const configKey = `model_providers.${CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID}.http_headers`
async function retained(roundId: string, token = "fixture-round-token") {
  let acquisitionId = ""
  const releases: unknown[] = []
  const transport: ManagedLocalRoundLeaseTransport = { acquire: async input => { acquisitionId = input.acquisitionId; return { token, binding } },
    release: async input => { releases.push(input) } }
  const lease = await retainManagedLocalRoundLease({ transport, modelTag: "fixture", roundId, binding, signal: new AbortController().signal })
  return { lease, acquisitionId, releases }
}

test("retained authority carries the ORIGINAL acquisition nonce/token/binding and release uses exactly that claim", async () => {
  const f = await retained("round-A", "fixture-token-A")
  assert.ok(f.lease.requestAuthority, "held lease must expose request authority, not only a release closure")
  assert.deepEqual(f.lease.requestAuthority, { contract: "v1", acquisitionId: f.acquisitionId, leaseToken: "fixture-token-A", binding, roundId: "round-A", modelTag: "fixture" })
  assert.equal(Object.isFrozen(f.lease.requestAuthority), true)
  assert.equal(Object.isFrozen(f.lease.requestAuthority.binding), true)
  await f.lease.release()
  assert.deepEqual(f.releases, [{ token: "fixture-token-A", acquisitionId: f.acquisitionId, roundId: "round-A", bindingHeader: JSON.stringify(binding) }])
})

test("round operation captures model/run/transport before await rather than borrowing a later caller mutation", async () => {
  let finish!: (value: { token: string; binding: typeof binding }) => void
  const pending = new Promise<{ token: string; binding: typeof binding }>(resolve => { finish = resolve })
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const releases: { roundId: string }[] = []
  const input = { transport: { acquire: async () => { entered(); return pending }, release: async (value: { roundId: string }) => { releases.push(value) } },
    modelTag: "fixture", roundId: "round-original", binding, signal: new AbortController().signal }
  const acquiring = retainManagedLocalRoundLease(input)
  await started
  input.roundId = "round-new"; input.modelTag = "other-model"
  finish({ token: "fixture-token", binding })
  const lease = await acquiring
  await lease.release()
  assert.equal(releases[0]!.roundId, "round-original")
  assert.equal(lease.requestAuthority.modelTag, "fixture")
})

test("production managed preparation cannot silently run legacy when Round transport is missing", async () => {
  const prep = createManagedLocalPreparation({ runId: "run", modelId: "local:fixture", modelTag: "fixture", modelLabel: "Fixture", requireRoundLease: true,
    signal: new AbortController().signal, onLoading: () => {}, trace: () => {}, wait: async () => ({ ok: true, instanceBinding: binding, contextWindowTokens: 32768 }) })
  await assert.rejects(prep.modelReady, /round_lease_transport_required/)
  await prep.dispose()
})

test("two operations sharing native history keep private request headers separate; no Round secret enters env or shared TOML", async () => {
  await mkdir(process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR!, { recursive: true })
  const rootDir = await mkdtemp(path.join(process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR!, "round-config-"))
  const continuity = { rootDir, workspaceId: "workspace", conversationId: "conversation", authority: {
    tenantId: "tenant", userId: "user", identitySource: "fixture", identityProvider: "fixture", sessionId: "session", accountId: "account", connectionId: "connection" } }
  const a = await retained("round-A", "fixture-round-secret-A"), b = await retained("round-B", "fixture-round-secret-B")
  const make = (claim: typeof a, runId: string) => createCodevalancheCodexLocalEngineHome({ baseUrl: "http://127.0.0.1:11540", token: "fixture-selected-api-grant", modelTag: "fixture",
    modelContextWindow: 32768, instanceBinding: binding, managedRunId: runId, continuity, roundRequestAuthority: claim.lease.requestAuthority })
  const homeA = await make(a, "round-A"), homeB = await make(b, "round-B")
  assert.equal(homeA.home, homeB.home, "native thread/cache identity must remain stable")
  assert.ok(homeA.nativeThreadConfig, "Codex needs request-local config overrides")
  const headersA = homeA.nativeThreadConfig[configKey] as Record<string, string>
  const headersB = homeB.nativeThreadConfig![configKey] as Record<string, string>
  assert.equal(headersA["X-Codevalanche-Round-Contract"], "v1")
  assert.equal(headersA["X-Codevalanche-Round-Acquisition-Id"], a.acquisitionId)
  assert.equal(headersA["X-Codevalanche-Round-Lease-Token"], "fixture-round-secret-A")
  assert.equal(headersA["X-Codevalanche-Run-Id"], "round-A")
  assert.equal(headersB["X-Codevalanche-Round-Acquisition-Id"], b.acquisitionId)
  assert.equal(headersB["X-Codevalanche-Round-Lease-Token"], "fixture-round-secret-B")
  assert.equal(Object.isFrozen(headersA), true)
  const config = await readFile(path.join(homeB.home, "config.toml"), "utf8")
  assert.match(config, /X-Codevalanche-Round-Contract.*v1/)
  for (const secret of ["fixture-round-secret-A", "fixture-round-secret-B", a.acquisitionId, b.acquisitionId]) {
    assert.ok(!config.includes(secret)); assert.ok(!JSON.stringify(homeA.env).includes(secret)); assert.ok(!JSON.stringify(homeB.env).includes(secret))
  }
  // The API-key env NAME is the N1 lane's (claude/upf-n1); here only the grant may travel in env.
  assert.deepEqual(Object.keys(homeA.env), [CODEVALANCHE_CODEX_LOCAL_ENGINE_API_KEY_ENV], "no managed header variable in native env on a Round run")
  assert.doesNotMatch(config, /env_http_headers/u)
  await homeA.dispose(); await homeB.dispose(); await a.lease.release(); await b.lease.release()
})

test("a mismatched Round binding/owner is refused before publishing a native config", async () => {
  const f = await retained("round-A")
  await assert.rejects(createCodevalancheCodexLocalEngineHome({ baseUrl: "http://127.0.0.1:11540", token: "fixture-grant", modelTag: "fixture", modelContextWindow: 32768,
    instanceBinding: binding, managedRunId: "round-B", roundRequestAuthority: f.lease.requestAuthority }), /round.*mismatch/)
  await f.lease.release()
})

test("a held Round with no matching native config is refused, never downgraded to legacy", async () => {
  const f = await retained("round-A", "fixture-token-A")
  assert.throws(() => managedRoundCodexThreadParameters({ authority: f.lease.requestAuthority, config: undefined, providerId: CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID }), /local_round_native_config_required/)
  assert.throws(() => managedRoundCodexThreadParameters({ authority: f.lease.requestAuthority, providerId: CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID,
    config: { model_provider: CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID, [configKey]: { "X-Codevalanche-Round-Contract": "v1", "X-Codevalanche-Round-Acquisition-Id": f.acquisitionId, "X-Codevalanche-Round-Lease-Token": "other-token" } } }), /local_round_native_config_required/)
  assert.deepEqual(managedRoundCodexThreadParameters({ authority: undefined, config: undefined, providerId: CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID }), {})
  await f.lease.release()
})

// Review F3: Stop between model-ready and the home write. The preparation's
// measured config step ends with the run's OWN stop reason before any home work
// runs (never "local_round_request_authority_required"), and the held lease is
// released exactly once, with its own token.
test("Stop after model-ready and before the home write ends as the run's own stop, never an authority refusal; the held lease is released once", async () => {
  const run = new AbortController(), releases: (string | undefined)[] = []
  const prep = createManagedLocalPreparation({ runId: "run-stop", modelId: "local:fixture", modelTag: "fixture", modelLabel: "Fixture", requireRoundLease: true,
    signal: run.signal, onLoading: () => {}, trace: () => {}, wait: async () => ({ ok: true, instanceBinding: binding, contextWindowTokens: 32768 }),
    roundLeaseTransport: { acquire: async () => ({ token: "fixture-stop-token", binding }), release: async input => { releases.push(input.token) } } })
  assert.equal((await prep.modelReady).ok, true)
  assert.ok(prep.roundRequestAuthority, "the held Round is readable while the run is live")
  const stop = new Error("fixture user Stop")
  run.abort(stop)
  assert.equal(prep.roundRequestAuthority, undefined, "a stopped run hands no authority to a home")
  let homeWork = 0
  await assert.rejects(prep.measure("config_write", async () => { homeWork += 1 }), (error: unknown) => error === stop)
  assert.equal(homeWork, 0, "no home is written after Stop")
  await prep.dispose(); await prep.dispose()
  assert.deepEqual(releases, ["fixture-stop-token"])
})

// L4.md:73 / review F2: the bind check covers the WHOLE managed header map. A
// config with the right nonce/token but another instance binding or run id is
// a foreign request scope, refused here before Codex starts a thread.
test("binding a native config checks the full binding/run header map against the held Round, not only the three Round fields", async () => {
  const f = await retained("round-A", "fixture-token-A")
  const own = { "X-Codevalanche-Instance-Binding": JSON.stringify(binding), "X-Codevalanche-Run-Id": "round-A",
    "X-Codevalanche-Round-Contract": "v1", "X-Codevalanche-Round-Acquisition-Id": f.acquisitionId, "X-Codevalanche-Round-Lease-Token": "fixture-token-A" }
  const bind = (headers: Record<string, string>) => managedRoundCodexThreadParameters({ authority: f.lease.requestAuthority, providerId: CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID,
    config: { model_provider: CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID, [configKey]: headers } })
  assert.deepEqual(bind(own).config?.[configKey], own, "the operation's own complete map binds")
  const { ["X-Codevalanche-Instance-Binding"]: _binding, ...withoutBinding } = own
  const { ["X-Codevalanche-Run-Id"]: _run, ...withoutRun } = own
  for (const [label, headers] of [
    ["another instance binding", { ...own, "X-Codevalanche-Instance-Binding": JSON.stringify({ ...binding, modelGeneration: 9 }) }],
    ["a binding with an extra field", { ...own, "X-Codevalanche-Instance-Binding": JSON.stringify({ ...binding, extra: 1 }) }],
    ["an unreadable binding", { ...own, "X-Codevalanche-Instance-Binding": "{" }],
    ["no binding", withoutBinding],
    ["another run id", { ...own, "X-Codevalanche-Run-Id": "round-B" }],
    ["no run id", withoutRun],
  ] as const) assert.throws(() => bind(headers as Record<string, string>), /local_round_native_config_required/, label)
  await f.lease.release()
})

test("a held Round joins the operation secret list read by the output coalescer and notifications; a held lease without authority refuses", async () => {
  const f = await retained("round-A", "fixture-redact-token")
  const operation = createManagedRoundCodexOperation("fixture-api-key")
  assert.deepEqual(claimManagedRoundForCodexHome(operation, { binding, roundRequestAuthority: f.lease.requestAuthority }, {}), { roundRequestAuthority: f.lease.requestAuthority })
  assert.deepEqual(operation.secrets, ["fixture-api-key", "fixture-redact-token"])
  assert.throws(() => claimManagedRoundForCodexHome(createManagedRoundCodexOperation(null), { binding, roundRequestAuthority: undefined }, {}), /local_round_request_authority_required/)
  assert.deepEqual(claimManagedRoundForCodexHome(createManagedRoundCodexOperation(null), { binding }, undefined), {}, "no transport = no Round (synthetic seams only)")
  await f.lease.release()
})
