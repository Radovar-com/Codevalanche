import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { deriveProviderReportedOccupancyPercent as percent } from "../../app/studio/_components/contextWindowUsage.ts"

test("the Studio meter rounds the same exact token fractions as native mission reports", () => {
  const rows = JSON.parse(readFileSync(new URL("./context-occupancy-percent.json", import.meta.url), "utf8"))
  assert.equal(rows.length, 48)
  const report = { kind: "retained_context", source: "provider_reported", precision: "exact" }
  for (const [used, window, tenths] of rows) {
    const actual = percent({ ...report, activeContextTokens: used, effectiveWindowTokens: window })
    assert.equal(actual, tenths / 10, used + "/" + window)
  }
  for (const missing of [0, -1, null]) {
    assert.equal(percent({ ...report, activeContextTokens: 1, effectiveWindowTokens: missing }), null)
  }
})
