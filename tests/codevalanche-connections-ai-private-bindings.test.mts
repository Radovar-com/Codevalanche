import assert from "node:assert/strict"
import test from "node:test"
import { deriveCodevalancheProviderInstance } from "../lib/ai/codevalancheProviderConnectionDerivation.ts"
import { CodevalancheConnectionsRuntimeAuthority } from "../lib/desktop/codevalancheConnectionsRuntimeBindings.ts"

const A = "cvconn_57d36edf-742f-4a59-a2ef-0de53e3ca266"
const B = "cvconn_460f0293-0f42-411b-befa-fd8cc7269928"
const alias = deriveCodevalancheProviderInstance({ driverId: "openai", binding: { kind: "account", accountRef: null } }).providerInstanceId
function binding(connectionId = A, version = 1, credentialValue: string | null = `synthetic-A-${version}`) {
  return {
    connectionId, providerId: "openai", credentialValue, runConfig: {},
    activation: {
      activationId: `activation-${connectionId}-${version}`, connectionId, configRevision: version,
      credentialRef: credentialValue === null ? null : { credentialId: `credential-${connectionId}`, version: `version-${version}` },
      storeEpoch: "store-one", policyId: "codevalanche-api-key", policyRevision: 1, enabledForNewRuns: true,
    },
  }
}
function setup() {
  const authority = new CodevalancheConnectionsRuntimeAuthority()
  const challenge = authority.apply({ operation: "challenge" })
  assert.equal(challenge.ok, true)
  assert.equal(typeof challenge.incarnationId, "string")
  const incarnationId = challenge.incarnationId as string
  const snapshot = {
    operation: "snapshot", incarnationId, storeEpoch: "store-one", storeRevision: 1,
    legacyDefaults: { openai: A }, connections: [binding(), binding(B, 1, "synthetic-B-1")],
  }
  assert.equal(authority.apply(snapshot).ok, true)
  return { authority, incarnationId, snapshot }
}
function fence(authority: CodevalancheConnectionsRuntimeAuthority, incarnationId: string, mutationId = "mutation-A", expectedActivationId = binding().activation.activationId) {
  return authority.apply({ operation: "fence", incarnationId, storeEpoch: "store-one", connectionId: A, mutationId, expectedActivationId })
}
function publication(incarnationId: string, next = binding(A, 2), mutationId = "mutation-A", storeRevision = 2) {
  return { operation: "publish", incarnationId, storeEpoch: "store-one", storeRevision, mutationId, legacyDefault: true, ...next }
}

test("cold managed IDs refuse; legacy remains distinguishable until native publishes its snapshot", () => {
  const authority = new CodevalancheConnectionsRuntimeAuthority()
  assert.throws(() => authority.capture({ connectionId: A, providerId: "openai" }), /connection_runtime_cold/u)
  assert.equal(authority.capture({ connectionId: alias, providerId: "openai" }), null)
  const challenge = authority.apply({ operation: "challenge" })
  assert.equal(authority.apply({ operation: "snapshot", incarnationId: challenge.incarnationId, storeEpoch: "empty-store", storeRevision: 0, legacyDefaults: {}, connections: [] }).ok, true)
  // An empty store keeps the 1.0.1 ambient env key for the legacy alias (null lease).
  assert.equal(authority.capture({ connectionId: alias, providerId: "openai" }), null)
})

test("same-vendor A/B leases carry exact keys privately and never serialize a credential", () => {
  const { authority } = setup()
  const a = authority.capture({ connectionId: A, providerId: "openai" })!
  const b = authority.capture({ connectionId: B, providerId: "openai" })!
  assert.equal(authority.readCredential(a), "synthetic-A-1")
  assert.equal(authority.readCredential(b), "synthetic-B-1")
  assert.equal(authority.readCredential(authority.capture({ connectionId: alias, providerId: "openai" })!), "synthetic-A-1")
  assert.equal(authority.readCredential(authority.capture({ connectionId: "codevalanche-secret://openai", providerId: "openai" })!), "synthetic-A-1")
  assert.equal(JSON.stringify([a, b, authority.publicState()]).includes("synthetic-"), false)
  assert.throws(() => authority.readCredential({ ...a }), /connection_run_lease_invalid/u)
  assert.throws(() => authority.capture({ connectionId: A, providerId: "deepseek" }), /connection_provider_mismatch/u)
})

test("fence before activation blocks only A, rotation invalidates A leases and leaves B current", () => {
  const { authority, incarnationId } = setup()
  const a = authority.capture({ connectionId: A, providerId: "openai" })!
  const b = authority.capture({ connectionId: B, providerId: "openai" })!
  assert.equal(fence(authority, incarnationId).ok, true)
  assert.equal(authority.isCurrent(a), false)
  assert.equal(authority.isCurrent(b), true)
  assert.throws(() => authority.capture({ connectionId: A, providerId: "openai" }), /connection_mutation_pending/u)
  assert.equal(authority.apply(publication(incarnationId)).ok, true)
  assert.equal(authority.readCredential(authority.capture({ connectionId: A, providerId: "openai" })!), "synthetic-A-2")
  assert.equal(authority.isCurrent(a), false)
  assert.equal(authority.isCurrent(b), true)
  assert.equal(fence(authority, incarnationId, "delayed-old-fence").ok, false)
  assert.equal(authority.isCurrent(b), true)
})

test("clear preserves managed alias ownership and never borrows B or an ambient key", () => {
  const { authority, incarnationId } = setup()
  assert.equal(fence(authority, incarnationId).ok, true)
  assert.equal(authority.apply(publication(incarnationId, binding(A, 2, null))).ok, true)
  assert.throws(() => authority.capture({ connectionId: alias, providerId: "openai" }), /connection_credential_missing/u)
  assert.equal(authority.readCredential(authority.capture({ connectionId: B, providerId: "openai" })!), "synthetic-B-1")
})

test("publish requires the exact pending fence; same terminal mutation with another value is refused", () => {
  const { authority, incarnationId } = setup()
  assert.equal(authority.apply(publication(incarnationId)).ok, false)
  assert.equal(fence(authority, incarnationId).ok, true)
  const publish = publication(incarnationId)
  assert.equal(authority.apply({ ...publish, mutationId: "foreign-mutation" }).ok, false)
  assert.equal(authority.apply(publish).ok, true)
  assert.equal(authority.apply(publish).ok, true, "lost ACK can be retried without another mutation")
  assert.equal(authority.apply({ ...publish, credentialValue: "synthetic-forged" }).ok, false)
  assert.equal(fence(authority, incarnationId).ok, false, "a terminal mutation cannot fence the new activation")
  assert.equal(authority.apply({ operation: "status", incarnationId, connectionId: A }).state, "ready")
})

test("a previous process's snapshot and publication cannot initialize its replacement", () => {
  const old = setup()
  const replacement = new CodevalancheConnectionsRuntimeAuthority()
  const nextNonce = replacement.apply({ operation: "challenge" }).incarnationId
  assert.notEqual(nextNonce, old.incarnationId)
  assert.equal(replacement.apply(old.snapshot).ok, false)
  assert.equal(replacement.apply(publication(old.incarnationId)).ok, false)
  assert.throws(() => replacement.capture({ connectionId: A, providerId: "openai" }), /connection_runtime_cold/u)
  assert.equal(replacement.apply({ ...old.snapshot, incarnationId: nextNonce }).ok, true)
})

test("snapshot validates all rows and aliases atomically; a failed row cannot install half an inventory", () => {
  const authority = new CodevalancheConnectionsRuntimeAuthority()
  const incarnationId = authority.apply({ operation: "challenge" }).incarnationId
  const snapshot = { operation: "snapshot", incarnationId, storeEpoch: "store-one", storeRevision: 1, legacyDefaults: { openai: A }, connections: [binding(), binding(B, 1, "synthetic-B-1")] }
  assert.equal(authority.apply({ ...snapshot, connections: [binding(), { ...binding(B), providerId: "unknown" }] }).ok, false)
  assert.throws(() => authority.capture({ connectionId: A, providerId: "openai" }), /connection_runtime_cold/u)
  assert.equal(authority.apply({ ...snapshot, connections: [binding(), binding()] }).ok, false)
  assert.equal(authority.apply({ ...snapshot, legacyDefaults: { deepseek: A } }).ok, false)
  assert.equal(authority.apply(snapshot).ok, true)
})

test("late snapshots cannot overwrite a newer generation or clear its fence", () => {
  const { authority, incarnationId, snapshot } = setup()
  assert.equal(fence(authority, incarnationId).ok, true)
  assert.equal(authority.apply(snapshot).ok, true, "identical replay acknowledges without removing the fence")
  assert.throws(() => authority.capture({ connectionId: A, providerId: "openai" }), /connection_mutation_pending/u)
  assert.equal(authority.apply(publication(incarnationId)).ok, true)
  assert.equal(authority.apply(snapshot).ok, false)
  assert.equal(authority.readCredential(authority.capture({ connectionId: A, providerId: "openai" })!), "synthetic-A-2")
})

test("explicit recovery can replace only the named fenced pair; an unrelated B change is rejected", () => {
  const { authority, incarnationId, snapshot } = setup()
  const b = authority.capture({ connectionId: B, providerId: "openai" })!
  assert.equal(fence(authority, incarnationId).ok, true)
  const recovered = { ...snapshot, storeRevision: 2, recovery: { [A]: "mutation-A" }, connections: [binding(A, 2), binding(B, 1, "synthetic-B-1")] }
  assert.equal(authority.apply({ ...recovered, connections: [binding(A, 2), binding(B, 2, "synthetic-B-2")] }).ok, false)
  assert.equal(authority.apply({ ...recovered, recovery: { [A]: "another-mutation" } }).ok, false)
  assert.equal(authority.apply(recovered).ok, true)
  assert.equal(authority.isCurrent(b), true)
  assert.equal(authority.readCredential(authority.capture({ connectionId: A, providerId: "openai" })!), "synthetic-A-2")
})

test("public metadata cannot change disabled admission by mutating a returned activation", () => {
  const { authority, incarnationId } = setup()
  assert.equal(fence(authority, incarnationId).ok, true)
  const disabled = binding(A, 2)
  disabled.activation.enabledForNewRuns = false
  assert.equal(authority.apply(publication(incarnationId, disabled)).ok, true)
  const state = authority.publicState()
  const projected = state.connections.find((entry) => entry.connectionId === A)!
  try { projected.activation.enabledForNewRuns = true } catch { /* frozen DTO is also valid */ }
  assert.throws(() => authority.capture({ connectionId: A, providerId: "openai" }), /connection_disabled/u)
})

test("recovery of the unchanged durable pair terminates its abandoned fence permanently", () => {
  const { authority, incarnationId, snapshot } = setup()
  assert.equal(fence(authority, incarnationId).ok, true)
  assert.equal(authority.apply({ ...snapshot, recovery: { [A]: "mutation-A" } }).ok, true)
  assert.equal(fence(authority, incarnationId).ok, false, "late pre-recovery work must not re-block a recovered pair")
  assert.equal(authority.readCredential(authority.capture({ connectionId: A, providerId: "openai" })!), "synthetic-A-1")
})

test("recovery of a first activation that never committed releases only its draft fence", () => {
  const { authority, incarnationId, snapshot } = setup()
  const draft = "cvconn_92616b07-9114-4df6-bf90-abeb3df036de"
  const first = { operation: "fence", incarnationId, storeEpoch: "store-one", connectionId: draft, mutationId: "draft-mutation", expectedActivationId: null }
  assert.equal(authority.apply(first).ok, true)
  assert.equal(authority.apply({ ...snapshot, recovery: { [draft]: "draft-mutation" } }).ok, true)
  assert.equal(authority.apply(first).ok, false)
  assert.equal(authority.apply({ ...first, mutationId: "draft-next-mutation" }).ok, true)
  assert.equal(authority.apply({ ...snapshot, recovery: { [draft]: "draft-next-mutation" }, connections: [binding(B, 1, "synthetic-B-1")] }).ok, false, "recovering a draft never deletes an active unrelated pair")
})

test("recovery never changes a credential or configuration under an existing activation identity", () => {
  for (const changed of [
    { ...binding(), credentialValue: "synthetic-replaced-without-activation" },
    { ...binding(), activation: { ...binding().activation, configRevision: 2 } },
    { ...binding(), activation: { ...binding().activation, credentialRef: { credentialId: "foreign-ref", version: "foreign-version" } } },
  ]) {
    const { authority, incarnationId, snapshot } = setup()
    const old = authority.capture({ connectionId: A, providerId: "openai" })!
    assert.equal(fence(authority, incarnationId).ok, true)
    assert.equal(authority.apply({ ...snapshot, storeRevision: 2, recovery: { [A]: "mutation-A" }, connections: [changed, binding(B, 1, "synthetic-B-1")] }).ok, false)
    assert.equal(authority.isCurrent(old), false)
  }
})

test("new activation strictly advances store revision but exact A retry survives an unrelated B publication", () => {
  const first = setup()
  assert.equal(fence(first.authority, first.incarnationId).ok, true)
  assert.equal(first.authority.apply(publication(first.incarnationId, binding(A, 2), "mutation-A", 1)).ok, false)
  const publishedA = publication(first.incarnationId)
  assert.equal(first.authority.apply(publishedA).ok, true)
  assert.equal(first.authority.apply({ operation: "fence", incarnationId: first.incarnationId, storeEpoch: "store-one", connectionId: B, mutationId: "mutation-B", expectedActivationId: binding(B, 1, "synthetic-B-1").activation.activationId }).ok, true)
  assert.equal(first.authority.apply({ ...publication(first.incarnationId, binding(B, 2, "synthetic-B-2"), "mutation-B", 3), legacyDefault: false }).ok, true)
  assert.equal(first.authority.apply(publishedA).ok, true)
  assert.equal(first.authority.publicState().storeRevision, 3)
})
