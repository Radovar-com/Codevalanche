import assert from "node:assert/strict"
import test from "node:test"
import { pickPlaylistNativeModel, pickPlaylistOfferedModel, readPlaylistModelsResponse } from "./models-response.ts"

const inventory = {
  schemaVersion: 1, generation: "contract-models", observedAt: "2026-11-06T00:00:00.000Z",
  sources: { apiKeys: "current", accounts: "current", local: "current" }, entries: [],
}
const dto = { source: "live", models: [], configuredConnectionInventory: inventory }

test("T021: the real models envelope without a top-level ok is accepted by the journey adapter", () => {
  assert.equal("ok" in dto, false)
  assert.deepEqual(readPlaylistModelsResponse({ ok: true, status: 200, data: dto }), inventory)
})

test("T021: HTTP refusal and invalid inventory still fail closed", () => {
  assert.throws(() => readPlaylistModelsResponse({ ok: false, status: 403, data: dto }))
  assert.throws(() => readPlaylistModelsResponse({ ok: true, status: 200, data: { ...dto, configuredConnectionInventory: null } }))
})

test("T021: native references without optional choice select a real qualified model through the production classifier", () => {
  const codex = {
    kind: "native_account" as const, method: "official_login" as const, harnessId: "codex" as const,
    driverId: "codex" as const, connectionId: "fixture-codex",
    modelReferences: ["codex:gpt-6-astra", "codex:gpt-6-sol", "codex:gpt-6-luna"].map(modelId =>
      ({ modelId, scope: "provider_catalog" as const, source: "provider_catalog" as const })),
  }
  const claude = {
    ...codex, harnessId: "claude-code" as const, driverId: "anthropic-cli" as const, connectionId: "fixture-claude",
    modelReferences: ["claude:claude-sonnet-4-5", "claude:claude-haiku-4-5-20251001", "claude:claude-haiku-5-5"].map(modelId =>
      ({ modelId, scope: "provider_catalog" as const, source: "provider_catalog" as const })),
  }
  assert.equal(pickPlaylistNativeModel(codex, "codex").modelId, "codex:gpt-6-sol")
  assert.equal(pickPlaylistNativeModel(claude, "claude-code").modelId, "claude:claude-haiku-5-5")
  assert.throws(() => pickPlaylistNativeModel({ ...claude, modelReferences: claude.modelReferences.slice(0, 2) }, "claude-code"), /Haiku 5\.5/u)
  assert.throws(() => pickPlaylistNativeModel({ ...codex, modelReferences: claude.modelReferences }, "codex"))
  assert.throws(() => pickPlaylistNativeModel(claude, "codex"))
})
test("automation setup takes the binding offered by the live model, not a descriptive connection UUID", () => {
  const choice = { connectionId: "actual-native-account", driverId: "codex", modelId: "gpt-6-sol", harnessId: "codex" }
  const data = { models: [{ id: "codex:gpt-6-sol", modelChoice: choice }] }
  assert.deepEqual(pickPlaylistOfferedModel(data, "codex:gpt-6-sol", "codex"), { modelId: "codex:gpt-6-sol", choice })
  assert.throws(() => pickPlaylistOfferedModel({ models: [] }, "codex:gpt-6-sol", "codex"))
  assert.throws(() => pickPlaylistOfferedModel({ models: [...data.models, ...data.models] }, "codex:gpt-6-sol", "codex"))
  assert.throws(() => pickPlaylistOfferedModel({ models: [{ ...data.models[0], modelChoice: { ...choice, harnessId: "claude-code" } }] }, "codex:gpt-6-sol", "codex"))
})

test("descriptive managed rows without an owned native source reference cannot seed an automation", () => {
  const choice = { connectionId: "cvconn_65487525-1420-43ac-8bc3-909a53dad001", driverId: "codex", modelId: "gpt-6-sol", harnessId: "codex" }
  assert.throws(() => pickPlaylistOfferedModel({ models: [{ id: "codex:gpt-6-sol", modelChoice: choice }] }, "codex:gpt-6-sol", "codex"))
  const bound = { ...choice, options: { nativeSourceRef: "ns1_synthetic-owned-source" } }
  assert.equal(pickPlaylistOfferedModel({ models: [{ id: "codex:gpt-6-sol", modelChoice: bound }] }, "codex:gpt-6-sol", "codex").choice.connectionId, choice.connectionId)
})
