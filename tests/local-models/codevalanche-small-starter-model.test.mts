import assert from "node:assert/strict"
import test from "node:test"
import { findCodevalancheDesktopLocalAiCatalogModel } from "../../lib/desktop/codevalancheDesktopLocalAiCatalog.ts"
import { readCodevalancheOnboardingLocalAiEvidence } from "../../lib/desktop/onboarding/codevalancheOnboardingSources.ts"

const SMALL = "creator-local:qwen3.5:9b"
// What the projects route says when it still names the large starter.
const supplement = {
  freeDiskBytes: 200e9, starterModelLabel: "Qwen3.8 27B", starterModelSizeBytes: 16_464_440_224,
  starterModelMemory: { bytes: 64 * 1024 ** 3, kind: "recommended" as const },
}

test("the walk names, sizes and downloads the starter this computer was offered", () => {
  const small = findCodevalancheDesktopLocalAiCatalogModel(SMALL)
  assert.ok(small?.gguf)
  assert.equal(small.gguf.license.id, "apache-2.0")
  const evidence = readCodevalancheOnboardingLocalAiEvidence({
    ok: true,
    status: { available: true, installedModels: [] },
    firstRun: { hardwareVerdict: "runnable", starterLaunch: { modelId: SMALL, qualification: "not_required" } },
  }, supplement)
  assert.equal(evidence.starterModelId, SMALL)
  assert.equal(evidence.starterModelLabel, small.label)
  assert.equal(evidence.starterModelSizeBytes, small.gguf.sizeBytes)
  assert.deepEqual(evidence.starterModelMemory, { bytes: 16 * 1024 ** 3, kind: "recommended" })
})

test("a starter this build does not know keeps the route's own facts", () => {
  for (const starterLaunch of [undefined, { modelId: "creator-local:unknown", qualification: "not_required" }]) {
    const evidence = readCodevalancheOnboardingLocalAiEvidence({ ok: true, status: {}, firstRun: { starterLaunch } }, supplement)
    assert.equal(evidence.starterModelId, undefined)
    assert.equal(evidence.starterModelLabel, "Qwen3.8 27B")
    assert.equal(evidence.starterModelSizeBytes, supplement.starterModelSizeBytes)
  }
})
