import "./_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import {
  parseCodevalancheAgentChildActivityEnvelope,
} from "../lib/agent/codevalancheAgentChildActivityEnvelope.ts"

test("child activity parser rejects unrelated stdout and unbounded or malformed envelopes", () => {
  assert.equal(parseCodevalancheAgentChildActivityEnvelope("plain stdout"), null)
  assert.equal(parseCodevalancheAgentChildActivityEnvelope(JSON.stringify({
    format: "codevalanche.child_activity.v1",
    source: "claude_cli",
    childId: "x".repeat(300),
    parentChildId: null,
    label: "Too long",
    role: null,
    status: "working",
  })), null)
  assert.equal(parseCodevalancheAgentChildActivityEnvelope(JSON.stringify({
    format: "codevalanche.child_activity.v1",
    source: "claude_cli",
    childId: "toolu_1",
    parentChildId: null,
    label: "Invalid status",
    role: null,
    status: "passed",
  })), null)
  assert.equal(parseCodevalancheAgentChildActivityEnvelope(JSON.stringify({
    format: "codevalanche.child_activity.v1",
    source: "codex_app_server",
    childId: "child_1",
    parentChildId: null,
    label: "Child",
    role: null,
    status: "working",
    rootRunId: "x".repeat(300),
    goalId: "goal_1",
  })), null)
})

test("child activity preserves bounded root-run and goal correlation", () => {
  assert.deepEqual(parseCodevalancheAgentChildActivityEnvelope(JSON.stringify({
    format: "codevalanche.child_activity.v1",
    source: "codex_app_server",
    childId: "child_1",
    parentChildId: null,
    label: "Child",
    role: null,
    status: "working",
    rootRunId: "run_root_1",
    correlationId: "correlation_root_1",
    goalId: "goal_root_1",
    inheritedProfile: {
      evidence: "root_thread_configuration",
      modelId: "codex:gpt-5.5",
      reasoningEffort: "medium",
    },
  })), {
    format: "codevalanche.child_activity.v1",
    source: "codex_app_server",
    childId: "child_1",
    parentChildId: null,
    label: "Child",
    role: null,
    status: "working",
    rootRunId: "run_root_1",
    correlationId: "correlation_root_1",
    goalId: "goal_root_1",
    inheritedProfile: {
      evidence: "root_thread_configuration",
      modelId: "codex:gpt-5.5",
      reasoningEffort: "medium",
    },
  })
})

// Defect 10 (owner, 9 Oct 2026): a subagent cut off half-way was called "Done".
test("defect 10: the envelope carries stopped", () => {
  const parsed = parseCodevalancheAgentChildActivityEnvelope(JSON.stringify({
    format: "codevalanche.child_activity.v1", source: "claude_cli", childId: "toolu_1", parentChildId: null, label: "Child", role: null, status: "stopped",
  }))
  assert.equal(parsed?.status, "stopped")
})
