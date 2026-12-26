import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { announceAlternateModelUsageFailure, subscribeAlternateModelQuotaPause } =
  await import("../../app/studio/_components/containers/agentChatAlternateModelContinuation.ts")
const { isCodevalancheContinueLocalFailure } =
  await import("../../app/studio/_components/codevalancheStudioContinueLocalOfferModel.ts")

const engine = readFileSync(new URL("../../desktop/native/rust/codevalanche-agent-runtime/src/runtime/failure_classes.rs", import.meta.url), "utf8")
// The workspace_ rows answer the quota pause itself; no run ends with them.
const limits = [...engine.matchAll(/\("([a-z0-9_]+)", Limit\)/gu)].map(match => match[1]!).filter(code => !code.startsWith("workspace_"))

function offered(failedReason: string): boolean {
  let seen = 0
  const stop = subscribeAlternateModelQuotaPause(() => { seen++ })
  try {
    announceAlternateModelUsageFailure({ draft: { modelId: "codex:gpt-5-codex" } as never, runId: "run-1",
      runContext: { workspaceId: "w", conversationId: "c" }, status: "failed", failedReason })
  } finally { stop() }
  return seen === 1
}

test("every usage limit the engine ends a run with offers another model and the local one", () => {
  assert.ok(limits.includes("codex_cli_rate_limited") && limits.includes("claude_cli_rate_limited"), "the engine's list is read")
  assert.deepEqual(limits.filter(code => !offered(code)), [], "another model")
  assert.deepEqual(limits.filter(failedReason => !isCodevalancheContinueLocalFailure({ failedModelId: "codex:gpt-5-codex", failedReason })), [], "local model")
})

test("a failure that is not a usage limit offers neither", () => {
  for (const failedReason of ["codex_native_turn_failed", "claude_cli_provider_no_credit", "run_budget_exhausted"]) {
    assert.equal(offered(failedReason), false, failedReason)
    assert.equal(isCodevalancheContinueLocalFailure({ failedModelId: "codex:gpt-5-codex", failedReason }), false, failedReason)
  }
})
