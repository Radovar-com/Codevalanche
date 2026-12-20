import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"
test("native refusal document and CSP are generated from the unchanged Node authorities", () => {
  assert.doesNotThrow(() => execFileSync(process.execPath, ["scripts/astra131/generate-refusal.mts", "--check"], { stdio: "pipe" }))
})
