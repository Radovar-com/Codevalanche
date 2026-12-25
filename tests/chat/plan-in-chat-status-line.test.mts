import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheResponseTimelineParts } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { parseCodevalancheAgentPlanEnvelope } from "../../lib/agent/codevalancheAgentPlanEnvelope.ts"

/**
 * Plan in chat 2.1 (Maintainer, 7 Dec 2026, variant A): while the agent works the
 * conversation shows its plan with ticks under "Plan · 2 of 5" and ONE status
 * line, "Working · 3m · <what it does>". What it does is the plan's current
 * step, else a short description of the activity -- never the raw command.
 */

const BASE = {
  runHistory: [],
  isRunningAgent: true,
  runningMode: "chat" as const,
  runningStatusLabel: "Running desktop agent",
  runningElapsedMs: 180_000,
  showLiveStatus: true,
  runningReviewCompare: null,
  workspaceRevisionNotice: null,
}

function projection(plan: unknown) {
  return { runId: "run_7", status: "running_external_agent", agentPlan: plan, childActivities: [] } as never
}

test("the status line names the plan's current step and the plan counts its ticks", () => {
  const parts = buildCodevalancheResponseTimelineParts({
    ...BASE,
    projection: projection({
      planId: "claude_todo_plan",
      steps: [
        { id: "a", title: "Read the screens", state: "done" },
        { id: "b", title: "Wire the RO rules to the screens", state: "in_progress" },
        { id: "c", title: "Run the tests", state: "pending" },
      ],
      currentStepId: "b",
      activity: { kind: "run", target: "npx vitest run --reporter dot" },
    }),
  })
  const plan = parts.find((part) => part.kind === "plan")
  assert.ok(plan && plan.kind === "plan")
  assert.equal(plan.lineActivity, "Wire the RO rules to the screens")
  assert.equal(plan.planHeader, "Plan · 1 of 3")
  // Without a plan the line describes the activity in plain words.
  const live = buildCodevalancheResponseTimelineParts({
    ...BASE,
    projection: projection({ planId: "p", steps: [], currentStepId: null, activity: { kind: "run", target: "npx vitest run --reporter dot" } }),
  }).find((part) => part.kind === "plan" || part.kind === "live")
  assert.ok(live && live.kind === "plan")
  assert.equal(live.lineActivity, "Running the tests")
  for (const [activity, words] of [
    [{ kind: "run", target: "rm -rf build && ls" }, "Running a command"],
    [{ kind: "edit", target: "app/screens/HomeScreen.tsx" }, "Editing HomeScreen.tsx"],
    [{ kind: "search", target: "TODO" }, "Searching the project"],
    [{ kind: "read", target: "src/a.ts" }, "Reading files"],
  ] as const) {
    const part = buildCodevalancheResponseTimelineParts({ ...BASE, projection: projection({ planId: "p", steps: [], currentStepId: null, activity }) })
      .find((entry) => entry.kind === "plan")
    assert.ok(part && part.kind === "plan")
    assert.equal(part.lineActivity, words)
  }
})

test("a command still being checked for safety is said before the plan's step", () => {
  const wire = { format: "codevalanche.agent_plan.v1", source: "codex_app_server", planId: "codex_plan", currentStepId: "a", updatedAt: "2026-12-23T00:00:00.000Z",
    steps: [{ id: "a", title: "Clean the build", state: "in_progress" }], activity: { kind: "guard" } }
  const plan = parseCodevalancheAgentPlanEnvelope(wire)
  assert.deepEqual(plan?.activity, { kind: "guard" })
  const part = buildCodevalancheResponseTimelineParts({ ...BASE, projection: projection(plan) }).find((entry) => entry.kind === "plan")
  assert.ok(part && part.kind === "plan")
  assert.equal(part.lineActivity, "Checking that a command is safe to run")
})
