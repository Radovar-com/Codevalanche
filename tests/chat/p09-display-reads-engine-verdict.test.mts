import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

/**
 * P09 · P4a (execuția 36): the screen draws the engine's verdict, not the
 * projection's own `status`. The "Canceling 0s" row that stayed under "The run
 * was stopped…" (COR-Y) was the live row drawn from a projection whose
 * `status` still said `cancel_requested` while the engine's `nativeRunStatus`
 * already said `cancelled`.
 */
const RUN = "run_p09_display"
const projection = (status: string, nativeRunStatus?: string, extra: Record<string, unknown> = {}) => ({
  runId: RUN, status, ...(nativeRunStatus ? { nativeRunStatus } : {}), childActivities: [], ...extra,
}) as never
const timeline = {
  runHistory: [], isRunningAgent: false, runningMode: "write" as const, runningStatusLabel: "",
  runningElapsedMs: 0, runningReviewCompare: null, workspaceRevisionNotice: null, showLiveStatus: true,
}
const recovery = {
  lastConfirmedToolCallId: "tool_1", uncertainToolCallId: "tool_2", verification: "unverified", finding: null,
}

test("the display status: lifecycle from the engine, Studio sub-status only while the engine says the run is at work", async () => {
  const { readCodevalancheAgentStudioDisplayStatus } = await import("../../lib/agent/codevalancheAgentRunStatusTable.ts")
  const cases: Array<[string, string | undefined, string]> = [
    // The engine's end, cut-off or Stop wins over a projection that has not caught up.
    ["cancel_requested", "cancelled", "cancelled"],
    ["running", "cancelled", "cancelled"],
    ["running", "failed", "failed"],
    ["running_external_agent", "finished", "finished"],
    ["external_diff_decided", "finished", "finished"],
    ["external_diff_ready", "cancelled", "cancelled"],
    ["running", "interrupted", "interrupted"],
    ["running", "cancel_requested", "cancel_requested"],
    // While the engine says "at work", the Studio presents the moment its own way.
    ["running_external_agent", "running", "running_external_agent"],
    ["waiting_remote_approval", "running", "waiting_remote_approval"],
    ["external_diff_ready", "running", "external_diff_ready"],
    ["cancel_requested", "running", "cancel_requested"],
    ["running", "waiting_approval", "running"],
    ["waiting_user_input", "waiting_user_input", "waiting_user_input"],
    // ...but never an end the engine has not recorded.
    ["cancelled", "running", "running"],
    ["finished", "running", "running"],
    ["interrupted", "running", "running"],
    ["failed", "waiting_approval", "running"],
    // No engine reading: the projection speaks for itself.
    ["cancel_requested", undefined, "cancel_requested"],
    ["external_diff_decided", undefined, "external_diff_decided"],
  ]
  for (const [status, native, expected] of cases) {
    assert.equal(readCodevalancheAgentStudioDisplayStatus(projection(status, native) as never), expected, `${status} / ${native}`)
  }
  assert.equal(readCodevalancheAgentStudioDisplayStatus(null), undefined)
})

test("the live row under a stopped run says Canceled, not Canceling, and offers no Stop", async () => {
  const { buildCodevalancheResponseTimelineParts } = await import("../../app/studio/_components/codevalancheResponseTimelineModel.ts")
  const parts = buildCodevalancheResponseTimelineParts({ ...timeline, projection: projection("cancel_requested", "cancelled") })
  const live = parts.find((part) => part.kind === "live")
  assert.ok(live, "the ended run keeps its verdict row")
  assert.equal(live.label, "Canceled")
  assert.equal(live.cancelRequested, false)
  assert.equal(live.canCancel, false)
  // The Stop just pressed still shows Canceling while the engine says the run is at work.
  const pressed = buildCodevalancheResponseTimelineParts({ ...timeline, isRunningAgent: true, projection: projection("cancel_requested", "running") })
    .find((part) => part.kind === "live")
  assert.equal(pressed?.label, "Canceling")
  assert.equal(pressed?.canCancel, false)
})

test("a run the engine calls interrupted shows its recovery card even when the projection still says running", async () => {
  const { buildCodevalancheResponseTimelineParts } = await import("../../app/studio/_components/codevalancheResponseTimelineModel.ts")
  const parts = buildCodevalancheResponseTimelineParts({ ...timeline, projection: projection("running", "interrupted", { recovery }) })
  assert.ok(parts.some((part) => part.kind === "recovery"), "the recovery card is drawn")
  const live = parts.find((part) => part.kind === "live")
  assert.notEqual(live?.label, "Working")
})

test("the plan header reads the engine's verdict", async () => {
  const { buildCodevalancheResponseTimelineParts } = await import("../../app/studio/_components/codevalancheResponseTimelineModel.ts")
  const agentPlan = { steps: [{ id: "a", title: "Step", state: "in_progress" }], currentStepId: "a", activity: null }
  const plan = buildCodevalancheResponseTimelineParts({ ...timeline, projection: projection("cancel_requested", "cancelled", { agentPlan }) })
    .find((part) => part.kind === "plan")
  assert.ok(plan)
  assert.equal(plan.running, false)
  assert.equal(plan.cancelRequested, false)
  assert.equal(plan.canCancel, false)
})

test("the folder line, the spoken status and the context meter read the engine's verdict", async () => {
  const { resolveCodevalancheResponseTimelineRunFolder } = await import("../../app/studio/_components/codevalancheResponseTimelineRunFolder.ts")
  assert.equal(resolveCodevalancheResponseTimelineRunFolder(projection("running", "cancelled", { runFolder: "C:/work" }), false), null)
  assert.ok(resolveCodevalancheResponseTimelineRunFolder(projection("running", "running", { runFolder: "C:/work" }), false))
  // The app's own folder has an internal id for a name: the line is not drawn.
  assert.equal(resolveCodevalancheResponseTimelineRunFolder(projection("running", "running", { runFolder: "/home/me/.creator-workspaces/local-dev/" + "cws_" + "f95d1970-df4d-43dd-8aca-3eac06bd6b1e" }), false), null)
  // So has an agent's own copy.
  assert.equal(resolveCodevalancheResponseTimelineRunFolder(projection("running", "running", { runFolder: "C:\\Users\\me\\.creator-desktop\\worktrees\\0123456789ab\\ba9876543210" }), false), null)

  const { buildCodevalancheRunStatusAnnouncement } = await import("../../app/studio/_components/codevalancheStudioRunStatusAnnouncement.ts")
  const spoken = buildCodevalancheRunStatusAnnouncement({
    projection: projection("cancel_requested", "cancelled", { pendingApproval: null, pendingRemoteApproval: null, pendingUserQuestion: null }),
    isRunningAgent: false, runningStatusLabel: "",
  })
  assert.equal(spoken?.key, `cancelled:${RUN}`)
  const interrupted = buildCodevalancheRunStatusAnnouncement({
    projection: projection("running", "interrupted", { pendingApproval: null, pendingRemoteApproval: null, pendingUserQuestion: null }),
    isRunningAgent: false, runningStatusLabel: "",
  })
  assert.equal(interrupted?.key, `interrupted:${RUN}`)

  const { isCodevalancheContextOccupancyInvalidated } = await import("../../app/studio/_components/contextWindowUsage.ts")
  const compacted = { codex: { itemCounts: { contextCompaction: 1 } }, contextOccupancy: null }
  assert.equal(isCodevalancheContextOccupancyInvalidated(projection("running_external_agent", "finished", compacted)), true)
  assert.equal(isCodevalancheContextOccupancyInvalidated(projection("finished", "running", compacted)), false)
})

/**
 * P09 · P4b: the composer, the recovery choice and the queue's settlement read
 * the same verdict. Only the status source changes; what the composer draws
 * for each status is untouched.
 */
test("the recovery choice belongs to the run the engine calls interrupted", async () => {
  const { readAgentChatInterruptedRunId } = await import("../../app/studio/_components/containers/useAgentChatRunRecovery.ts")
  assert.equal(readAgentChatInterruptedRunId(projection("running", "interrupted")), RUN, "engine interrupted, projection behind")
  assert.equal(readAgentChatInterruptedRunId(projection("interrupted", "cancelled")), null, "the engine already ended it")
  assert.equal(readAgentChatInterruptedRunId(projection("interrupted", "running")), null, "the engine says it is at work")
  assert.equal(readAgentChatInterruptedRunId(projection("interrupted")), RUN, "no engine reading: the projection's own")
  assert.equal(readAgentChatInterruptedRunId(null), null)
})

test("a run taken from the queue settles on the engine's verdict", async () => {
  const { readAgentChatQueueClaimSettledStatus } = await import("../../app/studio/_components/containers/agentChatQueueSettlement.ts")
  const read = (status: string, native?: string, onResult?: string) => readAgentChatQueueClaimSettledStatus({
    ...(onResult ? { nativeRunStatus: onResult } : {}), projection: projection(status, native),
  } as never)
  assert.equal(read("cancel_requested", undefined, "cancelled"), "cancelled")
  assert.equal(read("running", "failed"), "failed", "the projection's own engine reading counts too")
  assert.equal(read("external_diff_decided", undefined, "finished"), "finished")
  assert.equal(read("finished", undefined, "running"), "running", "no end the engine has not recorded")
  assert.equal(read("cancelled"), "cancelled", "no engine reading: the projection's own")
})

test("the composer reacts to the engine's verdict, through the one display rule", async () => {
  const { readFileSync } = await import("node:fs")
  const path = await import("node:path")
  const source = readFileSync(path.join(import.meta.dirname, "..", "..", "app", "studio", "_components", "CodevalancheStudioChatComposerView.tsx"), "utf8")
  assert.match(source, /const runDisplayStatus = readCodevalancheAgentStudioDisplayStatus\(input\.desktopAgentProjection\) \?\? null/u)
  assert.match(source, /\|\| runDisplayStatus === "interrupted"\n\s+\|\| runDisplayStatus === "failed"/u)
  assert.match(source, /projectionStatus=\{runDisplayStatus\}/u)
  assert.doesNotMatch(source, /desktopAgentProjection\?\.status\b/u, "no composer branch reads the projection's own status")
  const { readCodevalancheAgentStudioDisplayStatus } = await import("../../lib/agent/codevalancheAgentRunStatusTable.ts")
  // What the composer hides its companion for: interrupted or failed, as the engine says.
  const hides = (status: string, native?: string) => ["interrupted", "failed"].includes(readCodevalancheAgentStudioDisplayStatus(projection(status, native)) ?? "")
  assert.equal(hides("running", "interrupted"), true)
  assert.equal(hides("running", "failed"), true)
  assert.equal(hides("failed", "running"), false)
  assert.equal(hides("interrupted", "cancelled"), false)
})
