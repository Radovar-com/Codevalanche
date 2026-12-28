import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheChatProjection } from "../../lib/agent/codevalancheChatProjection.ts"

// The screen folds live events; the engine folds the same events when it reads a
// saved run. Both sides answer these cases (Rust: tests/run_os_shared_cases.rs),
// so a chat never changes its tools, questions or receipts when it is reopened.
type Case = { name: string; state: CodevalancheAgentRunState; events: CodevalancheAgentEvent[]; expected: unknown }
const { generatedAt, cases } = JSON.parse(
  readFileSync(new URL("../fixtures/contracts/run-os-shared-cases.json", import.meta.url), "utf8"),
) as { generatedAt: string; cases: Case[] }

for (const { name, state, events, expected } of cases) {
  test(`run-os: ${name}`, () => {
    const { runOs, receipts } = buildCodevalancheChatProjection({ state, events, generatedAt, view: "run-os" })
    const bundle = runOs && receipts ? { projection: runOs, receipts } : null
    assert.deepEqual(JSON.parse(JSON.stringify(bundle)), expected)
  })
}
