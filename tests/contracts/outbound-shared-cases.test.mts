import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  classifyCodevalancheOutboundAddress,
  createCodevalancheOutboundHttpClient,
  type CodevalancheOutboundHttpClass,
} from "../../lib/runtime/codevalancheOutboundHttpClient.ts"

// One table for the three doors a request leaves through. Rust answers it in
// codevalanche-conversations/src/voice/outbound_tests.rs and
// codevalanche-ai-connections/src/transport/shared_cases_tests.rs.
// `artifact_download` is not in it: only the engine downloads models, so only
// the engine admits files above 32 GiB.
type Budget = { totalMs: number; idleMs: number; requestBytes: number; responseBytes: number }
const { addresses, budgets } = JSON.parse(
  readFileSync(new URL("../fixtures/contracts/outbound-shared-cases.json", import.meta.url), "utf8"),
) as { addresses: Record<string, string>; budgets: Record<CodevalancheOutboundHttpClass, Budget> }

test("every door sorts an address alike", () => {
  for (const [address, expected] of Object.entries(addresses)) {
    assert.equal(classifyCodevalancheOutboundAddress(address), expected, address)
  }
})

// A class budget cannot be read, only tightened: its own value is the highest accepted.
for (const [purpose, budget] of Object.entries(budgets) as [CodevalancheOutboundHttpClass, Budget][]) {
  test(`${purpose} has the budget the engine gives it`, () => {
    for (const [field, value] of [
      ["responseTotalTimeoutMs", budget.totalMs],
      ["responseBodyIdleTimeoutMs", budget.idleMs],
      ["maxRequestBytes", budget.requestBytes],
      ["maxResponseBytes", budget.responseBytes],
    ] as const) {
      assert.doesNotThrow(() => createCodevalancheOutboundHttpClient({ policies: { [purpose]: { [field]: value } } }), field)
      assert.throws(() => createCodevalancheOutboundHttpClient({ policies: { [purpose]: { [field]: value + 1 } } }), field)
    }
  })
}
