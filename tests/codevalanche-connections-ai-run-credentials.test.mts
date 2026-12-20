import assert from "node:assert/strict"
import test from "node:test"
import { CodevalancheConnectionsRuntimeAuthority } from "../lib/desktop/codevalancheConnectionsRuntimeBindings.ts"
import {
  withCodevalancheConnectionRunCredentials,
  readCodevalancheConnectionRunCredential,
  bindCodevalancheConnectionRunEnvironment,
  isCodevalancheConnectionRunEnvironmentCurrent,
  createCodevalancheConnectionRunAbortSignal,
} from "../lib/desktop/codevalancheConnectionsRunCredentials.ts"

const A = "cvconn_57d36edf-742f-4a59-a2ef-0de53e3ca266"
const B = "cvconn_460f0293-0f42-411b-befa-fd8cc7269928"
function setup(authority = new CodevalancheConnectionsRuntimeAuthority()) {
  const incarnationId = authority.apply({ operation: "challenge" }).incarnationId
  const connections = [A, B].map((connectionId, i) => ({
    connectionId, providerId: "openai", credentialValue: `synthetic-${i}`, runConfig: {},
    activation: { activationId: `activation-${i}`, connectionId, configRevision: 1, credentialRef: { credentialId: `credential-${i}`, version: "version-1" }, storeEpoch: "store-one", policyId: "codevalanche-api-key", policyRevision: 1, enabledForNewRuns: true },
  }))
  assert.equal(authority.apply({ operation: "snapshot", incarnationId, storeEpoch: "store-one", storeRevision: 1, legacyDefaults: { openai: A }, connections }).ok, true)
  return { authority, incarnationId }
}

test("interleaved HTTP invocation scopes keep same-vendor A/B exact without writing the source env", async () => {
  const { authority } = setup()
  const env = { OPENAI_API_KEY: "ambient-fixture", DEEPSEEK_API_KEY: "other-fixture" }
  let release!: () => void
  const entered = new Promise<void>((resolve) => { release = resolve })
  const a = withCodevalancheConnectionRunCredentials({ providerId: "openai", connectionId: A, env, authority }, async () => {
    await entered
    return readCodevalancheConnectionRunCredential("openai", env)
  })
  const b = withCodevalancheConnectionRunCredentials({ providerId: "openai", connectionId: B, env, authority }, async () => {
    const key = readCodevalancheConnectionRunCredential("openai", env)
    release()
    return key
  })
  assert.deepEqual(await Promise.all([a, b]), ["synthetic-0", "synthetic-1"])
  assert.deepEqual(env, { OPENAI_API_KEY: "ambient-fixture", DEEPSEEK_API_KEY: "other-fixture" })
})

test("the post-await credential boundary refuses a fenced A while B remains usable", async () => {
  const { authority, incarnationId } = setup()
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  const a = withCodevalancheConnectionRunCredentials({ providerId: "openai", connectionId: A, env: {}, authority }, async () => {
    await barrier
    return readCodevalancheConnectionRunCredential("openai", {})
  })
  assert.equal(authority.apply({ operation: "fence", incarnationId, storeEpoch: "store-one", connectionId: A, mutationId: "rotation-A", expectedActivationId: "activation-0" }).ok, true)
  release()
  await assert.rejects(a, /connection_run_lease_stale/u)
  assert.equal(await withCodevalancheConnectionRunCredentials({ providerId: "openai", connectionId: B, env: {}, authority }, async () => readCodevalancheConnectionRunCredential("openai", {})), "synthetic-1")
})

test("native run env receives only its exact selected credential and tracks that instance's fence", () => {
  const { authority, incarnationId } = setup()
  const env = { PATH: "fixture-bin", OPENAI_API_KEY: "ambient-fixture", DEEPSEEK_API_KEY: "other-fixture", ANTHROPIC_AUTH_TOKEN: "forbidden-fixture" }
  const a = bindCodevalancheConnectionRunEnvironment({ providerId: "openai", connectionId: A, env, authority })
  const b = bindCodevalancheConnectionRunEnvironment({ providerId: "openai", connectionId: B, env, authority })
  assert.equal(a.env.OPENAI_API_KEY, "synthetic-0")
  assert.equal(a.env.DEEPSEEK_API_KEY, undefined)
  assert.equal(a.env.ANTHROPIC_AUTH_TOKEN, undefined)
  assert.equal(a.env.PATH, "fixture-bin")
  assert.equal(env.OPENAI_API_KEY, "ambient-fixture")
  assert.equal(isCodevalancheConnectionRunEnvironmentCurrent(a.env), true)
  assert.equal(authority.apply({ operation: "fence", incarnationId, storeEpoch: "store-one", connectionId: A, mutationId: "rotation-A", expectedActivationId: "activation-0" }).ok, true)
  assert.equal(isCodevalancheConnectionRunEnvironmentCurrent(a.env), false)
  assert.equal(isCodevalancheConnectionRunEnvironmentCurrent(b.env), true)
})

test("legacy pre-migration calls remain explicit, while unknown explicit identities never borrow a key", async () => {
  const authority = new CodevalancheConnectionsRuntimeAuthority()
  const env = { OPENAI_API_KEY: "legacy-fixture" }
  assert.equal(await withCodevalancheConnectionRunCredentials({ providerId: "openai", env, authority }, async () => readCodevalancheConnectionRunCredential("openai", env)), "legacy-fixture")
  assert.throws(() => bindCodevalancheConnectionRunEnvironment({ providerId: "openai", connectionId: "foreign-identity", env, authority }), /connection_instance_unknown/u)
  assert.throws(() => bindCodevalancheConnectionRunEnvironment({ providerId: "openai", connectionId: A, env, authority }), /connection_runtime_cold/u)
})

test("nested native HTTP entry reuses its invocation lease and never recaptures a newer key", async () => {
  const { authority, incarnationId } = setup()
  await withCodevalancheConnectionRunCredentials({ providerId: "openai", connectionId: A, env: {}, authority }, async () => {
    assert.equal(await withCodevalancheConnectionRunCredentials({ providerId: "openai", connectionId: A }, async () => readCodevalancheConnectionRunCredential("openai", {})), "synthetic-0")
    assert.equal(authority.apply({ operation: "fence", incarnationId, storeEpoch: "store-one", connectionId: A, mutationId: "rotation-A", expectedActivationId: "activation-0" }).ok, true)
    assert.throws(() => withCodevalancheConnectionRunCredentials({ providerId: "openai", connectionId: A }, () => "must-not-run"), /connection_run_lease_stale/u)
  })
})

test("a pre-migration legacy invocation and env are revoked when native first publishes managed custody", async () => {
  const authority = new CodevalancheConnectionsRuntimeAuthority()
  const env = { OPENAI_API_KEY: "legacy-before-migration" }
  const bound = bindCodevalancheConnectionRunEnvironment({ providerId: "openai", env, authority })
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  const pending = withCodevalancheConnectionRunCredentials({ providerId: "openai", env, authority }, async () => {
    await barrier
    return readCodevalancheConnectionRunCredential("openai", env)
  })
  setup(authority)
  release()
  await assert.rejects(pending, /connection_run_lease_stale/u)
  assert.equal(isCodevalancheConnectionRunEnvironmentCurrent(bound.env), false)
})

test("fence synchronously aborts only A's SDK signal; disposed registrations stay detached", () => {
  const { authority, incarnationId } = setup()
  const a = withCodevalancheConnectionRunCredentials({ providerId: "openai", connectionId: A, env: {}, authority }, createCodevalancheConnectionRunAbortSignal)
  const b = withCodevalancheConnectionRunCredentials({ providerId: "openai", connectionId: B, env: {}, authority }, createCodevalancheConnectionRunAbortSignal)
  const detached = withCodevalancheConnectionRunCredentials({ providerId: "openai", connectionId: A, env: {}, authority }, createCodevalancheConnectionRunAbortSignal)
  detached.dispose()
  assert.equal(a.signal?.aborted, false)
  assert.equal(authority.apply({ operation: "fence", incarnationId, storeEpoch: "store-one", connectionId: A, mutationId: "rotation-A", expectedActivationId: "activation-0" }).ok, true)
  assert.equal(a.signal?.aborted, true)
  assert.match(String(a.signal?.reason), /connection_run_lease_stale/u)
  assert.equal(b.signal?.aborted, false)
  assert.equal(detached.signal?.aborted, false)
  a.dispose(); b.dispose()
})

test("the first native snapshot synchronously aborts a legacy SDK request captured while cold", () => {
  const authority = new CodevalancheConnectionsRuntimeAuthority()
  const pending = withCodevalancheConnectionRunCredentials({ providerId: "openai", env: { OPENAI_API_KEY: "legacy-fixture" }, authority }, createCodevalancheConnectionRunAbortSignal)
  assert.equal(pending.signal?.aborted, false)
  setup(authority)
  assert.equal(pending.signal?.aborted, true)
  pending.dispose()
})
