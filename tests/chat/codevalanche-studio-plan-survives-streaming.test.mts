import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheResponseTimelineParts } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"

/**
 * The owner, 2026-09-04: a Fable turn ran for sixteen minutes and 2857 journal
 * events — Bash after Bash — and the transcript showed streamed prose and a
 * pulsing "Receiving response", nothing else, so the run read as dead and was
 * cancelled by hand. The plan block was suppressed the moment the first token
 * arrived, because `showLiveStatus` goes false for a streaming entry to stop
 * the plain live pill repeating that same indicator. A plan repeats nothing.
 */

function projection(input: {
  steps: Array<{ id: string; title: string; state: "pending" | "in_progress" | "done" }>
  activity?: { kind: string; target?: string } | null
}) {
  return {
    runId: "run_291",
    status: "running_external_agent",
    agentPlan: {
      planId: "claude_todo_plan",
      steps: input.steps,
      currentStepId: input.steps.find((step) => step.state === "in_progress")?.id ?? null,
      activity: input.activity ?? null,
    },
    childActivities: [],
  } as never
}

const BASE = {
  runHistory: [],
  isRunningAgent: true,
  runningMode: "chat" as const,
  runningStatusLabel: "Running desktop agent",
  runningElapsedMs: 964_000,
  runningReviewCompare: null,
  workspaceRevisionNotice: null,
}

test("a published plan renders even while the assistant is streaming text", () => {
  const parts = buildCodevalancheResponseTimelineParts({
    ...BASE,
    projection: projection({
      steps: [
        { id: "step_1", title: "Read the runtime", state: "done" },
        { id: "step_2", title: "Fix the resolver", state: "in_progress" },
      ],
      activity: { kind: "run", target: "npm test" },
    }),
    // The panel sets this false as soon as the streamed entry has content.
    showLiveStatus: false,
  })
  const plan = parts.find((part) => part.kind === "plan")
  assert.ok(plan, "the plan must survive the stream")
  assert.equal(parts.some((part) => part.kind === "live"), false, "and it must not double with the plain pill")
})

test("with no plan published, the plain live pill still stands down for a streaming entry", () => {
  const parts = buildCodevalancheResponseTimelineParts({
    ...BASE,
    projection: { runId: "run_292", status: "running_external_agent", agentPlan: null, childActivities: [] } as never,
    showLiveStatus: false,
  })
  assert.equal(parts.some((part) => part.kind === "live" || part.kind === "plan"), false)
})

test("with no streaming entry the plain live pill is still offered", () => {
  const parts = buildCodevalancheResponseTimelineParts({
    ...BASE,
    projection: { runId: "run_293", status: "running_external_agent", agentPlan: null, childActivities: [] } as never,
    showLiveStatus: true,
  })
  assert.equal(parts.some((part) => part.kind === "live"), true)
})
