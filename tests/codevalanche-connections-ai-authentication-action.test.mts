import assert from "node:assert/strict"
import test from "node:test"
import { createAiConnectionsAuthenticationAction } from "../app/studio/settings/_components/aiConnectionsAuthenticationAction.ts"
import { AiConnectionsOperationOwner } from "../app/studio/settings/_components/aiConnectionsOperationOwner.ts"
const id = "cvconn_11111111-1111-4111-8111-111111111111" as any
const other = "cvconn_22222222-2222-4222-8222-222222222222" as any
const entry: any = { connectionId: id, driverId: "codex", configurationRevision: null, kind: "managed_account", managedConfiguration: { revision: 5, enabledForNewRuns: true } }
function answer(connectionId = id) {
  return { ok: true, connectionId, authentication: "verified", error: null,
    verification: { descriptiveVerificationContext: { providerId: "codex", connectionId, configRevision: null,
      credentialRef: null, activationId: null, storeEpoch: "native-owner", runtimeRevision: "source-generation", policyId: "native-login", policyRevision: 1,
      context: { routeId: "codex", methodId: "official_login", environmentId: "desktop", accountId: "acct_aaaaaaaa", selectionId: null, scopeId: "settings" },
      authorityGeneration: "auth-authority", observationGeneration: 1 },
      receipt: { state: "verified", facet: "authentication", effects: ["network"], observedAtMs: 1 } } }
}

test("official authentication reads time out after twenty seconds and Try again probes again", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const owner = new AiConnectionsOperationOwner(async () => true)
  let calls = 0
  const run = createAiConnectionsAuthenticationAction(owner, async () => ++calls === 1 ? new Promise(() => {}) : Response.json(answer()))
  const first = run(entry)
  t.mock.timers.tick(20_000)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(owner.read()[0].phase, "failed")
  assert.equal((await first).state, "failed")
  assert.equal((await owner.read()[0].retry!()).state, "completed")
  assert.equal(calls, 2)
})
test("authentication Verify requests exact managed revision and accepts only its own authentication-specific receipt", async () => {
  const sent: unknown[] = []; let refreshed = 0
  const run = createAiConnectionsAuthenticationAction(new AiConnectionsOperationOwner(async () => { refreshed++; return true }), async (_url, init) => {
    sent.push(JSON.parse(init!.body as string)); return Response.json(answer())
  })
  assert.equal((await run(entry)).state, "completed")
  assert.deepEqual(sent, [{ connectionId: id, expectedManagedRevision: 5, intent: "verify" }]); assert.equal(refreshed, 1)
})
test("sibling, catalog-only and opaque failure responses never become a verified native account", async () => {
  const catalog = answer(); catalog.verification.receipt.facet = "catalog"
  for (const body of [answer(other), catalog, { ok: true, connectionId: id, rawOutput: "private" }]) {
    const run = createAiConnectionsAuthenticationAction(new AiConnectionsOperationOwner(async () => true), async () => Response.json(body))
    const result = await run(entry)
    assert.equal(result.state, "failed"); assert.equal(JSON.stringify(result).includes("private"), false)
  }
})
test("API key authentication is not fabricated from the native account checker", async () => {
  let called = false
  const run = createAiConnectionsAuthenticationAction(new AiConnectionsOperationOwner(async () => true), async () => { called = true; return Response.json(answer()) })
  assert.equal((await run({ ...entry, kind: "api_key" })).state, "failed"); assert.equal(called, false)
})
test("a same-ID receipt for a different native source or invented configuration revision is refused", async () => {
  for (const field of ["providerId", "configRevision"] as const) {
    const body = answer()
    Object.assign(body.verification.descriptiveVerificationContext, { [field]: field === "providerId" ? "anthropic-cli" : 0 })
    const run = createAiConnectionsAuthenticationAction(new AiConnectionsOperationOwner(async () => true), async () => Response.json(body))
    assert.equal((await run(entry)).state, "failed")
  }
})
