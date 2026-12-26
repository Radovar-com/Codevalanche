import assert from "node:assert/strict"
import test from "node:test"
import { localAiMemoryPressure, resolveCodevalancheLocalAiLibrary } from "../../app/studio/settings/_components/codevalancheDesktopLocalAiLibraryModel.ts"

const model = { modelId: "creator-local:fixture:7b", gguf: { sizeBytes: 8e9 } }

test("free RAM, not the installed total, changes the memory warning", () => {
  const hardware = { totalRamBytes: 64e9 }
  assert.equal(localAiMemoryPressure(model, { ...hardware, availableRamBytes: 20e9 }), false)
  assert.equal(localAiMemoryPressure(model, { ...hardware, availableRamBytes: 2e9 }), true)
  assert.equal(localAiMemoryPressure(model, { ...hardware, availableRamBytes: 0 }), true)
  for (const free of [null, -1, NaN]) {
    assert.equal(localAiMemoryPressure(model, { ...hardware, availableRamBytes: free }), false)
  }
  assert.equal(localAiMemoryPressure({ modelId: model.modelId }, { availableRamBytes: 0 }), false)
})

test("free video memory changes the warning, and the loaded model's share counts as free", () => {
  const GB = 2 ** 30
  const large = { modelId: "creator-local:fixture:14b", gguf: { sizeBytes: 12 * GB } }
  const hardware = { totalRamBytes: 32 * GB, availableRamBytes: 8 * GB, totalVramBytes: 16 * GB, gpuProbeStatus: "observed" }
  assert.equal(localAiMemoryPressure(large, { ...hardware, availableVramBytes: 14 * GB }), false)
  assert.equal(localAiMemoryPressure(large, { ...hardware, availableVramBytes: GB }), true)
  // Starting another model closes the loaded one first.
  assert.equal(localAiMemoryPressure(large, { ...hardware, availableVramBytes: GB }, 13 * GB), false)
  // Never measured is not the same as nothing free.
  assert.equal(localAiMemoryPressure(large, { ...hardware, availableVramBytes: null }, 13 * GB), false)
})

test("explicit sizing warnings stay with their own model, including native status values", () => {
  for (const verdict of ["too_large", "insufficient"] as const) {
    const hardware = { agentModels: [{ modelId: model.modelId, verdict }] }
    assert.equal(localAiMemoryPressure(model, hardware), true)
    assert.equal(localAiMemoryPressure({ ...model, modelId: "creator-local:other" }, hardware), false)
  }
  for (const verdict of ["compatible", "recommended", "runnable"] as const) {
    assert.equal(localAiMemoryPressure(model, {
      availableRamBytes: 1e9, agentModels: [{ modelId: model.modelId, verdict }],
    }), true, "a general sizing estimate cannot guarantee a load under memory pressure")
  }
})

const entry = (tag: string, sizeBytes: number, installed = true) => ({
  tag, modelId: "creator-local:" + tag, gguf: { sizeBytes }, installed, downloadable: true, cloudOnly: false,
})
const small = entry("small", 2e9)
const large = entry("large", 10e9)
const pending = entry("pending", 1e9, false)
const imported = entry("import-abcdef", 15e9)
const models = [pending, small, imported, large]
const input = {
  models,
  hardware: { agentModels: models.map(({ modelId }) => ({ modelId, verdict: "runnable" as const })) },
  compatibility: [], jobs: [], loadedTag: null, starterModelId: null,
}

test("catalog rows keep engine order, then unfinished downloads, without duplicate installs or registry rows", () => {
  for (const status of ["queued", "running", "paused", "failed", "canceled", "succeeded"] as const) {
    const jobs = [pending, large, imported].map(({ modelId }) => ({ modelId, status }))
    const result = resolveCodevalancheLocalAiLibrary({ ...input, jobs })
    const finished = status === "succeeded" || status === "canceled"
    assert.deepEqual(result.libraryCatalogModels, finished ? [small, large] : [small, large, pending])
    assert.equal(result.recommendation?.model ?? null, finished ? large : null)
  }
})

test("the saved load limit filters recommendations without hiding installed models", () => {
  const project = (allowed: string[]) => resolveCodevalancheLocalAiLibrary({
    ...input, starterModelId: large.modelId,
    hardware: { agentModels: input.hardware.agentModels.map(row => ({ ...row, withinLoadBudget: allowed.includes(row.modelId) })) },
  })
  assert.equal(project([large.modelId]).recommendation?.model, large)
  assert.deepEqual(project([small.modelId]).recommendation, { model: small, action: "start_model" })
  assert.deepEqual(project([pending.modelId]).recommendation, { model: pending, action: "pull" })
  assert.equal(project([]).recommendation, null)
  assert.deepEqual(project([]).libraryCatalogModels, [small, large])
  assert.equal(project([]).memoryPressure.size, 0)
})

test("prefer the runnable starter, keep the first size tie, suppress an already loaded winner", () => {
  const project = resolveCodevalancheLocalAiLibrary
  assert.deepEqual(project({ ...input, starterModelId: pending.modelId }).recommendation, { model: pending, action: "pull" })
  assert.equal(project({ ...input, loadedTag: large.tag }).recommendation, null)
  assert.equal(project({ ...input, hardware: null }).recommendation, null)
  const tie = { ...small, gguf: large.gguf }
  assert.equal(project({ ...input, models: [tie, large] }).recommendation?.model, tie)
  assert.equal(project({ ...input, compatibility: [{ modelId: large.modelId, verdict: "blocked" }] }).recommendation?.model, small)
  const low = project({ ...input, hardware: { ...input.hardware, availableRamBytes: 6e9 }, starterModelId: large.modelId })
  // Imports keep their sizing evidence even though their rows come from the registry.
  assert.deepEqual([...low.memoryPressure], [imported.modelId, large.modelId])
  assert.deepEqual(low.recommendation, { model: small, action: "start_model" })
})
