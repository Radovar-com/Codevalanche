import assert from "node:assert/strict"
import { test } from "node:test"

import { verifyCodevalancheRuntimePackSignatures } from "../../scripts/verify-codevalanche-runtime-pack-signatures.mjs"

// The on-demand pack sources (and their in-code descriptorSha256 pins) moved
// from lib/ai/runtimePackRegistry.ts to lib/ai/runtimePackSources.ts; the
// verifier must still find them, or every pinned descriptor reads as unbound.
test("every committed runtime-pack descriptor is bound, by its in-code pin or its signature", () => {
  const report = verifyCodevalancheRuntimePackSignatures()
  assert.deepEqual(report.errors, [])
  assert.ok(report.results.length >= 3)
  for (const entry of report.results) assert.equal(entry.bound, true, entry.descriptor)
  const codex = report.results.find((entry) => entry.descriptor.startsWith("codex-cli-"))
  assert.equal(codex?.regime, "on-demand-source-pin")
})
