import "../_helpers/declareTestRuntime.mts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()
const { buildAgentChatWatchedRunUserEntry } = await import("../../app/studio/_components/containers/agentChatWatchedRunLive.ts")

function events(input: Record<string, unknown>) {
  const event = (seq: number, kind: string, payload: unknown) => ({ v: 1, runId: "run", seq, ts: "2026-11-13T01:00:00Z", kind, payloadV: 1, payload })
  return [event(1, "run.started", { engine: { selectedModelId: "claude:fixture" } }), event(2, "tool.requested", { capabilityId: "external_agent.run", input })] as any
}

test("adopted background fallback creates no synthetic user bubble, while real and historical harness words stay exact", () => {
  const input = { harnessTurn: true, harnessTurnPromptFallback: true, displayPrompt: "Started by Claude Code" }
  assert.equal(buildAgentChatWatchedRunUserEntry({ runId: "run", events: events(input) }), null)
  for (const notice of ["A background task finished.", "Started by Claude Code"]) {
    const real = buildAgentChatWatchedRunUserEntry({ runId: "run", events: events({ harnessTurn: true, displayPrompt: notice }) })
    assert.equal(real?.body, notice, "unmarked native notice text is never guessed from English copy")
  }
  const notHarness = buildAgentChatWatchedRunUserEntry({ runId: "run", events: events({ harnessTurnPromptFallback: true, displayPrompt: "Owner words" }) })
  assert.equal(notHarness, null, "a fallback bit alone cannot create harness provenance")
})
