import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { CodevalancheWorkspaceAgentLoopClarificationSchema } from "../../lib/codevalanche/workspace/schemas/clarification.ts"

test("saved clarifications retain the request and its one to four questions", () => {
  const createdAt = "2026-10-28T10:34:56.000Z"
  const question = (id: string) => ({
    id, category: "scope", question: "Include the sample?", rationale: "Confirm scope",
    required: true, blocksExecution: true, options: [{ id: "yes", label: "Yes" }],
    allowOther: false, allowDecideForMe: false,
  })
  const request = {
    pausedRunId: "paused", workspaceId: "sample", prompt: "Draft", modelId: "sample", mode: "plan",
    questions: [question("q1")], createdAt,
    ambiguityReport: {
      needsClarification: true, complexityScore: 10, ambiguityScore: 30, affectedSurfaceCount: 1,
      missingCriticalDecisions: ["scope"], externalDesignSourceAttached: false, reasons: ["scope"],
    },
    implementationBrief: {
      goal: "Draft", confirmedScope: [], outOfScope: [], designSource: "workspace", fidelity: "close",
      language: "natural", executionMode: "direct", assumptions: [], userDecisions: {}, createdAt, runId: "run",
    },
  }
  const schema = CodevalancheWorkspaceAgentLoopClarificationSchema
  const saved = { status: "needs_clarification", request }
  assert.deepEqual(schema.parse(saved), saved)
  const withCount = (count: number) => schema.safeParse({
    ...saved, request: { ...request, questions: Array.from({ length: count }, (_, i) => question(String(i))) },
  }).success
  assert.equal(withCount(0), false)
  assert.equal(withCount(4), true)
  assert.equal(withCount(5), false)
  assert.equal(schema.safeParse({ ...saved, request: { ...request, pausedRunId: "" } }).success, false)
})
