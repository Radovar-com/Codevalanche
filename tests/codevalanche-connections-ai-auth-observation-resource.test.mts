import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheDesktopProviderCatalogResource } from "../lib/desktop/codevalancheDesktopProviderCatalogResource.ts"
import { CodevalancheConfiguredConnectionVerificationSchema } from "../lib/ai/codevalancheConfiguredConnections.ts"

const scope = { connectionId: "cvconn_11111111-1111-4111-8111-111111111111", configRevision: null,
  credentialRef: null, activationId: null, storeEpoch: "owned-native", runtimeRevision: "opaque-source",
  policyId: "managed-policy", policyRevision: 0,
  context: { routeId: "official-auth-status", methodId: "official_login", environmentId: "owned-environment", accountId: "opaque-account", selectionId: null, scopeId: "desktop-global" } }
test("authentication facet-only completion preserves an existing catalog value and freshness", async () => {
  const resource = createCodevalancheDesktopProviderCatalogResource<readonly string[]>({ now: () => 100, ttlMs: 1000 })
  const base = { providerId: "codex", explicitScope: scope, authorityGeneration: "native-authority" }
  await resource.resolveScoped({ ...base, ticket: 1, produce: async () => ({ status: "complete", value: ["model-a"] }) } as never)
  const answer = await resource.resolveScoped({ ...base, ticket: 2, refresh: true, facetOnly: true,
    verification: { intent: "verify", facet: "authentication", potentiallyBillable: false, effects: ["network"] },
    produce: async () => ({ status: "facet_only", verificationOutcome: "verified" }),
  } as never)
  assert.equal(answer.state, "fresh")
  assert.deepEqual(answer.value, ["model-a"])
  assert.equal(answer.error, null)
  assert.equal(answer.verification.state, "verified")
  assert.equal(answer.verification.facet, "authentication")
  assert.equal(answer.observedAtMs, 100)
})
test("failed authentication facet does not mark a retained catalog failed or partial", async () => {
  const resource = createCodevalancheDesktopProviderCatalogResource<readonly string[]>({ now: () => 100, ttlMs: 1000 })
  const base = { providerId: "codex", explicitScope: scope, authorityGeneration: "native-authority" }
  await resource.resolveScoped({ ...base, ticket: 1, produce: async () => ({ status: "complete", value: ["model-a"] }) } as never)
  const answer = await resource.resolveScoped({ ...base, ticket: 2, refresh: true, facetOnly: true,
    verification: { intent: "verify", facet: "authentication", potentiallyBillable: false, effects: ["network"] },
    produce: async () => ({ status: "facet_only", verificationOutcome: "failed" }),
  } as never)
  assert.equal(answer.state, "fresh")
  assert.deepEqual(answer.value, ["model-a"])
  assert.equal(answer.error, null)
  assert.equal(answer.verification.state, "failed")
})
test("descriptive native authentication keeps null config revision instead of inventing API revision0", () => {
  const verification = { descriptiveVerificationContext: { ...scope, providerId: "codex", authorityGeneration: "native-authority", observationGeneration: 1 },
    receipt: { state: "verified", facet: "authentication", effects: ["network"], observedAtMs: 100 } }
  assert.equal(CodevalancheConfiguredConnectionVerificationSchema.safeParse(verification).success, true)
  assert.equal(CodevalancheConfiguredConnectionVerificationSchema.safeParse({
    ...verification, descriptiveVerificationContext: { ...verification.descriptiveVerificationContext, providerId: "openai", context: { ...scope.context, methodId: "api_key" } },
  }).success, false, "API observations still require their actual nonnull configuration revision")
})
