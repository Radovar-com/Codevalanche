// The window folds a live run's steps itself; the engine folds the same journal
// when the run is read back. Both must show the person the same rows, so both
// answer the cases of one file: `steps_oracle.rs` in Rust, this file here.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRuntimeContracts.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { createCodevalancheAgentRunStepFold } = await import("../../lib/agent/codevalancheAgentRunSteps.ts")
const { createCodevalancheAgentSubagentTranscriptFold } = await import("../../lib/agent/codevalancheAgentSubagentTranscripts.ts")

type Case = { query: [string, string][]; status: number; raw: string }
type Scenario = { name: string; runId: string; events: CodevalancheAgentEvent[]; cases: Case[] }
type State = Pick<CodevalancheAgentRunState, "status" | "finishedAt">
const { scenarios } = JSON.parse(readFileSync(
  new URL("../fixtures/fn3-agent-runtime/steps-node.json", import.meta.url), "utf8").replaceAll("{{+}}", "")) as { scenarios: Scenario[] }

/** The engine's state after this event, as the live stream tells the window; null when it stays as it was. */
function stateAfter(event: CodevalancheAgentEvent): State | null {
  const payload = event.payload as { error?: { code?: string } } | null
  switch (event.kind) {
    case "run.finished": return { status: "finished", finishedAt: event.ts }
    case "run.failed": return { status: "failed", finishedAt: event.ts }
    case "run.cancelled": return { status: "cancelled", finishedAt: event.ts }
    case "run.recovery.decision": return { status: "running", finishedAt: null }
    case "tool.failed": return payload?.error?.code === "external_agent_interrupted_by_runtime_restart"
      ? { status: "interrupted", finishedAt: null } : null
    default: return null
  }
}

function follow<T extends { accept(event: CodevalancheAgentEvent): boolean; acceptRunState(state: State): boolean }>(
  fold: T, events: readonly CodevalancheAgentEvent[],
): T {
  for (const event of [...events].sort((left, right) => left.seq - right.seq)) {
    fold.accept(event)
    const state = stateAfter(event)
    if (state) fold.acceptRunState(state)
  }
  return fold
}

function windowAnswer(scenario: Scenario, query: Case["query"]) {
  try {
    return readAnswer(scenario, query)
  } catch (error) {
    // A journal neither side can fold is refused with the same words.
    return { ok: false, error: (error as Error).message }
  }
}

function readAnswer({ runId, events }: Scenario, query: Case["query"]) {
  const asked = Object.fromEntries([...query].reverse())
  const childId = asked.subagent?.trim().slice(0, 200) ?? ""
  if (childId) {
    const transcript = follow(createCodevalancheAgentSubagentTranscriptFold({ steps: { only: childId } }), events).get(childId)
    return transcript ? { ok: true, runId, transcript } : { ok: false, error: "subagent_not_found" }
  }
  if (asked.subagents === "summary") {
    return { ok: true, runId, subagents: follow(createCodevalancheAgentSubagentTranscriptFold({ steps: "none" }), events).summaries() }
  }
  return { ok: true, runId, steps: follow(createCodevalancheAgentRunStepFold({ runState: null }), events).snapshot() }
}

for (const scenario of scenarios) {
  test(`the window shows the engine's rows: ${scenario.name}`, () => {
    assert.ok(scenario.cases.length > 0)
    for (const { query, raw } of scenario.cases) {
      assert.deepEqual(JSON.parse(JSON.stringify(windowAnswer(scenario, query))), JSON.parse(raw), JSON.stringify(query))
    }
  })
}
