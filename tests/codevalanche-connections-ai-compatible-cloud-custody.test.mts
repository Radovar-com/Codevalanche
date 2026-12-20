import "./_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { CodevalancheConnectionPublicDtoSchema, CodevalancheConnectionPrepareRequestSchema } from "../lib/ai/codevalancheConnectionsContracts.ts"
import { CodevalancheConnectionPrivateBindingSchema } from "../lib/desktop/codevalancheConnectionsPrivatePublication.ts"
import { CodevalancheConnectionsRuntimeAuthority } from "../lib/desktop/codevalancheConnectionsRuntimeBindings.ts"
import { withCodevalancheConnectionRunCredentials, readCodevalancheConnectionRunCredential, readCodevalancheConnectionRunConfiguration, bindCodevalancheConnectionRunEnvironment } from "../lib/desktop/codevalancheConnectionsRunCredentials.ts"

const family = "openai-compatible-cloud"
const cid = (n: number) => `cvconn_5498e5dc-18b1-4794-bd61-a30d6f4a39${String(n).padStart(2, "0")}`
function binding(n: number, providerId = family) {
  return { connectionId: cid(n), providerId, activation: { activationId: `act-${n}`, connectionId: cid(n), configRevision: 1,
    credentialRef: { credentialId: `key-${n}`, version: "v1" }, storeEpoch: "epoch", policyId: "codevalanche-api-key", policyRevision: 1, enabledForNewRuns: true },
    credentialValue: `synthetic-key-${n}`, runConfig: providerId === family ? { baseUrl: `https://cloud-${n}.example/custom/v7`, protocol: "chat_completions" } : {} }
}
function fixture() {
  const authority = new CodevalancheConnectionsRuntimeAuthority()
  const incarnationId = authority.apply({ operation: "challenge" }).incarnationId
  const legacy = ["anthropic", "openai", "gemini", "openrouter", "deepseek", "grok", "zai", "moonshot", "meta", "groq"]
  const rows = [binding(1), binding(2), ...legacy.map((provider, n) => binding(n + 3, provider))]
  assert.equal(authority.apply({ operation: "snapshot", incarnationId, storeEpoch: "epoch", storeRevision: 1, legacyDefaults: {}, connections: rows }).ok, true)
  return { authority, incarnationId, rows }
}

test("cloud run configuration shares exact key lease, has no ambient alias and cannot be mutated by its reader", async () => {
  const { authority } = fixture()
  await Promise.all([1, 2].map(n => withCodevalancheConnectionRunCredentials({ providerId: family, connectionId: cid(n), authority }, async () => {
    await Promise.resolve()
    assert.equal(readCodevalancheConnectionRunCredential(family), `synthetic-key-${n}`)
    const config = readCodevalancheConnectionRunConfiguration() as { baseUrl: string }
    assert.equal(config.baseUrl, `https://cloud-${n}.example/custom/v7`)
    config.baseUrl = "https://mutated.example"
    assert.equal((readCodevalancheConnectionRunConfiguration() as { baseUrl: string }).baseUrl, `https://cloud-${n}.example/custom/v7`)
  })))
  for (const connectionId of [undefined, `codevalanche-secret://${family}`, `secret://${family}`]) {
    assert.throws(() => withCodevalancheConnectionRunCredentials({ providerId: family, connectionId, authority, env: { OPENAI_API_KEY: "ambient" } }, () => {}), /connection_instance_unknown/)
  }
  const source = { OPENAI_API_KEY: "ambient", ANTHROPIC_API_KEY: "ambient-2", PATH: "owned" }
  const { env } = bindCodevalancheConnectionRunEnvironment({ providerId: family, connectionId: cid(1), authority, env: source })
  assert.deepEqual(env, { PATH: "owned" }); assert.equal(source.OPENAI_API_KEY, "ambient")
  assert.throws(() => readCodevalancheConnectionRunConfiguration(), /connection_run_configuration_unavailable/)
})

test("changing cloud endpoint revokes only A; sibling and ten legacy captures remain current", () => {
  const { authority, incarnationId, rows } = fixture()
  const leases = rows.map(row => authority.capture({ providerId: row.providerId as any, connectionId: row.connectionId })!)
  assert.equal(authority.apply({ operation: "fence", incarnationId, storeEpoch: "epoch", connectionId: cid(1), mutationId: "change-a", expectedActivationId: "act-1" }).ok, true)
  assert.equal(authority.isCurrent(leases[0]), false)
  assert.throws(() => authority.readRunConfig(leases[0]), /connection_run_lease_stale/)
  const changed = { ...rows[0], activation: { ...rows[0].activation, activationId: "act-new", configRevision: 2 }, runConfig: { baseUrl: "https://changed.example/v2", protocol: "chat_completions" } }
  assert.equal(authority.apply({ operation: "publish", incarnationId, storeEpoch: "epoch", storeRevision: 2, mutationId: "change-a", legacyDefault: false, ...changed }).ok, true)
  for (let n = 1; n < leases.length; n++) { assert.equal(authority.isCurrent(leases[n]), true); assert.equal(authority.readCredential(leases[n]), rows[n].credentialValue) }
  const current = authority.capture({ connectionId: cid(1), providerId: family })!
  assert.deepEqual(authority.readRunConfig(current), changed.runConfig)
  assert.equal(authority.readCredential(current), rows[0].credentialValue)
  assert.equal(JSON.stringify(authority.publicState()).includes("synthetic"), false)
})

test("cloud wire contracts reject cross-family configuration, unsafe endpoints, extra key fields and default aliases", () => {
  const row = binding(1)
  const dto = { ...row, label: "Cloud", configRevision: 1, credentialRef: row.activation.credentialRef, mutationState: "idle", pendingMutationId: null,
    createdAt: "2026-10-21T00:00:00Z", updatedAt: "2026-10-21T00:00:00Z" } as any
  delete dto.credentialValue
  assert.equal(CodevalancheConnectionPublicDtoSchema.safeParse(dto).success, true)
  assert.equal(CodevalancheConnectionPublicDtoSchema.safeParse({ ...dto, runConfig: undefined }).success, false)
  assert.equal(CodevalancheConnectionPublicDtoSchema.safeParse({ ...dto, providerId: "openai" }).success, false)
  assert.equal(CodevalancheConnectionPrivateBindingSchema.safeParse({ ...row, providerId: "openai" }).success, false)
  assert.equal(CodevalancheConnectionPrivateBindingSchema.safeParse({ ...row, runConfig: {} }).success, false)
  for (const runConfig of [{ ...row.runConfig, apiKey: "synthetic" }, { ...row.runConfig, protocol: "responses" }, { ...row.runConfig, baseUrl: "https://127.0.0.1" }]) {
    assert.equal(CodevalancheConnectionPrepareRequestSchema.safeParse({ connectionId: cid(1), expectedRevision: 1, expectedActivationId: "act-1", patch: { runConfig }, secret: { operation: "preserve" } }).success, false)
  }
  const authority = new CodevalancheConnectionsRuntimeAuthority(), incarnationId = authority.apply({ operation: "challenge" }).incarnationId
  assert.equal(authority.apply({ operation: "snapshot", incarnationId, storeEpoch: "epoch", storeRevision: 1, legacyDefaults: { [family]: cid(1) }, connections: [row] }).ok, false)
})
