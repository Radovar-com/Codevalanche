import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheResponseTimelineParts } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"

/**
 * Plan in chat 4.1 (Maintainer, 7 Dec 2026, variant A): while a message the person
 * sent is delivered to the engine but not read yet, the ONE status line says
 * so -- "Working · 12m · Building the app, then reads your message". While the
 * agent waits for an approval: "Waiting for your answer · has a message to
 * read". The message itself answers nothing: the approval card stays.
 */
const BASE = {
  runHistory: [],
  isRunningAgent: true,
  runningMode: "chat" as const,
  runningStatusLabel: "Running desktop agent",
  runningElapsedMs: 720_000,
  showLiveStatus: true,
  runningReviewCompare: null,
  workspaceRevisionNotice: null,
}

const plan = {
  planId: "p",
  steps: [{ id: "a", title: "Build the app", state: "in_progress" }],
  currentStepId: "a",
  activity: null,
}

test("4.1 an unread message joins the status line, and waits beside an approval without answering it", () => {
  const working = { runId: "run_9", status: "running_external_agent", agentPlan: plan, childActivities: [] } as never
  const line = buildCodevalancheResponseTimelineParts({ ...BASE, projection: working, unreadMidRunMessage: true }).find((part) => part.kind === "plan")
  assert.ok(line && line.kind === "plan")
  assert.equal(line.lineActivity, "Build the app, then reads your message")
  const read = buildCodevalancheResponseTimelineParts({ ...BASE, projection: working, unreadMidRunMessage: false }).find((part) => part.kind === "plan")
  assert.ok(read && read.kind === "plan")
  assert.equal(read.lineActivity, "Build the app", "once read, the line names the work alone")

  const asking = {
    runId: "run_9", status: "waiting_remote_approval", agentPlan: plan, childActivities: [],
    pendingApproval: { approvalId: "ap1", scope: "shell.execute", commandPreview: "npm run build" },
  } as never
  const parts = buildCodevalancheResponseTimelineParts({ ...BASE, projection: asking, unreadMidRunMessage: true })
  assert.ok(parts.some((part) => part.kind === "approval"), "the approval still waits for the person")
  const waiting = parts.filter((part) => part.kind === "live" || part.kind === "plan")
  assert.equal(waiting.length, 1, "one status line")
  assert.equal(waiting[0]!.kind === "live" ? waiting[0]!.label : null, "Waiting for your answer · has a message to read")
  assert.ok(!buildCodevalancheResponseTimelineParts({ ...BASE, projection: asking, unreadMidRunMessage: false }).some((part) => part.kind === "live" || part.kind === "plan"))
})

test("4.1 only a message the engine holds and has not read counts as unread", async () => {
  const { hasCodevalancheUnreadMidRunMessage } = await import("../../app/studio/_components/codevalancheStudioMidRunMessageModel.ts")
  assert.equal(hasCodevalancheUnreadMidRunMessage([{ state: "steering", runId: "run_9" }], "run_9"), true)
  assert.equal(hasCodevalancheUnreadMidRunMessage([{ state: "picked_up", runId: "run_9" }], "run_9"), false)
  assert.equal(hasCodevalancheUnreadMidRunMessage([{ state: "sending", runId: "run_9" }], "run_9"), false)
  assert.equal(hasCodevalancheUnreadMidRunMessage([{ state: "steering", runId: "run_8" }], "run_9"), false)
})
