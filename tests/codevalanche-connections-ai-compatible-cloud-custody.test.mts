import "./_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { CodevalancheConnectionPublicDtoSchema, CodevalancheConnectionPrepareRequestSchema } from "../lib/ai/codevalancheConnectionsContracts.ts"

const family = "openai-compatible-cloud"
const cid = (n: number) => `cvconn_5498e5dc-18b1-4794-bd61-a30d6f4a39${String(n).padStart(2, "0")}`
function binding(n: number, providerId = family) {
  return { connectionId: cid(n), providerId, activation: { activationId: `act-${n}`, connectionId: cid(n), configRevision: 1,
    credentialRef: { credentialId: `key-${n}`, version: "v1" }, storeEpoch: "epoch", policyId: "codevalanche-api-key", policyRevision: 1, enabledForNewRuns: true },
    credentialValue: `synthetic-key-${n}`, runConfig: providerId === family ? { baseUrl: `https://cloud-${n}.example/custom/v7`, protocol: "chat_completions" } : {} }
}
test("cloud wire contracts reject cross-family configuration, unsafe endpoints and extra key fields", () => {
  const row = binding(1)
  const dto = { ...row, label: "Cloud", configRevision: 1, credentialRef: row.activation.credentialRef, mutationState: "idle", pendingMutationId: null,
    createdAt: "2026-10-21T00:00:00Z", updatedAt: "2026-10-21T00:00:00Z" } as any
  delete dto.credentialValue
  assert.equal(CodevalancheConnectionPublicDtoSchema.safeParse(dto).success, true)
  assert.equal(CodevalancheConnectionPublicDtoSchema.safeParse({ ...dto, runConfig: undefined }).success, false)
  assert.equal(CodevalancheConnectionPublicDtoSchema.safeParse({ ...dto, providerId: "openai" }).success, false)
  for (const runConfig of [{ ...row.runConfig, apiKey: "synthetic" }, { ...row.runConfig, protocol: "responses" }, { ...row.runConfig, baseUrl: "https://127.0.0.1" }]) {
    assert.equal(CodevalancheConnectionPrepareRequestSchema.safeParse({ connectionId: cid(1), expectedRevision: 1, expectedActivationId: "act-1", patch: { runConfig }, secret: { operation: "preserve" } }).success, false)
  }
})
