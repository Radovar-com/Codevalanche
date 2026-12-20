import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheDesktopProviderCatalogResource } from "../lib/desktop/codevalancheDesktopProviderCatalogResource.ts"
import { createCodevalancheDesktopConfiguredAuthenticationObserver } from "../lib/desktop/codevalancheDesktopConfiguredAuthentication.ts"

const target = { kind: "managed_profile", harnessId: "codex", profileId: "acct_11111111", configuredConnectionId: "cvconn_11111111-1111-4111-8111-111111111111" } as const
function fixture() {
  let reads = 0
  let current: any = { providerId: "codex", connectionId: target.configuredConnectionId, sourceKey: "profile:codex:acct_11111111",
    fingerprint: "private-source-fingerprint", subject: "private-account-subject", credentialPresent: true,
    environmentId: "owned-environment", managedRevision: 0, policyRevision: 0, detached: false }
  const resource = createCodevalancheDesktopProviderCatalogResource<readonly { id: string }[]>({ now: () => 100, ttlMs: 1000 })
  const observer = createCodevalancheDesktopConfiguredAuthenticationObserver({ resource, readSource: () => { reads++; return current }, now: () => 100 })
  return { resource, observer, get reads() { return reads }, get source() { return current }, set source(value: any) { current = value } }
}
test("source presence and catalog data alone cannot publish authentication", async () => {
  const f = fixture()
  assert.equal(f.observer.evidence(target, {}), null)
  assert.equal(f.reads, 0, "cold feed reads do not inspect a credential source before an owner observation")
  const scope = f.observer.describe(target, {})!
  await f.resource.resolveScoped({ ...scope, ticket: 1, produce: async () => ({ status: "complete", value: [{ id: "catalog-model" }] }) })
  assert.equal(f.observer.evidence(target, {}), null)
})
test("exact official readback publishes only authentication and keeps an existing catalog", async () => {
  const f = fixture()
  const scope = f.observer.describe(target, {})!
  await f.resource.resolveScoped({ ...scope, ticket: 1, produce: async () => ({ status: "complete", value: [{ id: "catalog-model" }] }) })
  assert.equal(await f.observer.observe({ target, env: {}, probe: async () => true }), true)
  const evidence = f.observer.evidence(target, {})!
  assert.equal(evidence.verification.receipt.facet, "authentication")
  assert.equal(evidence.verification.receipt.state, "verified")
  assert.equal(evidence.verification.descriptiveVerificationContext.configRevision, null)
  assert.deepEqual(f.resource.readScoped(scope).value, [{ id: "catalog-model" }])
  assert.equal(f.resource.readScoped(scope).state, "fresh")
  const dto = JSON.stringify(evidence)
  assert.equal(dto.includes(f.source.fingerprint), false)
  assert.equal(dto.includes(f.source.subject), false)
})
test("rotated credential source cannot accept a late successful authentication result", async () => {
  const f = fixture()
  let release!: () => void
  let entered!: () => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const checking = f.observer.observe({ target, env: {}, probe: async () => { entered(); await new Promise<void>(resolve => { release = resolve }); return true } })
  await ready
  f.source = { ...f.source, fingerprint: "rotated-private-source" }
  release()
  assert.equal(await checking, false)
  assert.equal(f.observer.evidence(target, {}), null)
  assert.equal(await f.observer.observe({ target, env: {}, probe: async () => true }), true)
  assert.equal(f.observer.evidence(target, {})?.verification.receipt.state, "verified")
})
test("subject, profile, identity and policy changes invalidate an old receipt; rename preserves it", async () => {
  const f = fixture()
  assert.equal(await f.observer.observe({ target, env: {}, probe: async () => true }), true)
  const original = { ...f.source }
  f.source = { ...original, managedRevision: 1 }
  assert.equal(f.observer.evidence(target, {})?.verification.receipt.state, "verified", "a display rename is not credential authority")
  for (const changed of [
    { fingerprint: "another-source" }, { subject: "another-subject" }, { policyRevision: 1 },
    { sourceKey: "profile:codex:acct_22222222" }, { connectionId: "cvconn_22222222-2222-4222-8222-222222222222" },
  ]) {
    f.source = { ...original, ...changed }
    assert.equal(f.observer.evidence(target, {}), null)
  }
})
test("official failure and source absence never become a verified authentication receipt", async () => {
  const f = fixture()
  assert.equal(await f.observer.observe({ target, env: {}, probe: async () => false }), false)
  assert.equal(f.observer.evidence(target, {})?.verification.receipt.state, "failed")
  f.source = { ...f.source, credentialPresent: false, fingerprint: null, subject: null }
  assert.equal(await f.observer.observe({ target, env: {}, probe: async () => true }), false)
  assert.equal(f.observer.evidence(target, {})?.verification.receipt.state, "inconclusive")
})
test("revision mismatch and unavailable private identity refuse before running a probe", async () => {
  const f = fixture()
  let calls = 0
  assert.equal(await f.observer.observe({ target, env: {}, expectedManagedRevision: 2, probe: async () => { calls++; return true } }), false)
  f.source = null
  assert.equal(await f.observer.observe({ target, env: {}, probe: async () => { calls++; return true } }), false)
  assert.equal(calls, 0)
})
