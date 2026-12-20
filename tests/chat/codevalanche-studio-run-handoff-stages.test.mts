import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheResponseTimelineParts } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { createCodevalancheChatPresentationState } from "../../lib/agent/codevalancheChatPresentationState.ts"
import { readCodevalancheAgentHandoff } from "../../lib/agent/codevalancheChatStudioPresentation.ts"
import { CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT } from "../../lib/agent/codevalancheHarnessPermissionModeReport.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"

/**
 * Tipar 3: "received" is not "started". Until the agent's first
 * own output, the one live line says which step the message reached, each
 * read from the run's journal, instead of a bare "working".
 */

function activity(handoff: string | undefined, runningStatusLabel = "Working") {
  const parts = buildCodevalancheResponseTimelineParts({
    projection: { runId: "run_1", status: "running_external_agent", childActivities: [], agentPlan: null, ...(handoff ? { handoff } : {}) } as never,
    runHistory: [],
    isRunningAgent: true,
    runningMode: "write",
    runningStatusLabel,
    runningElapsedMs: 1000,
    showLiveStatus: true,
    runningReviewCompare: null,
    workspaceRevisionNotice: null,
  } as never)
  const live = parts.find(part => part.kind === "live") as { activity?: string | null }
  return live.activity ?? null
}

test("the live line names the step a message reached before the agent answers", () => {
  assert.equal(activity("received"), CODEVALANCHE_STUDIO_MESSAGES_EN["studio.liveStatus.handoff.received"])
  assert.equal(activity("handed"), CODEVALANCHE_STUDIO_MESSAGES_EN["studio.liveStatus.handoff.handed"])
})

test("once the agent confirmed, its own activity speaks and no step is invented", () => {
  assert.equal(activity("confirmed"), null)
  assert.equal(activity(undefined), null)
  const streaming = activity("handed", "Receiving response")
  assert.ok(streaming && streaming !== CODEVALANCHE_STUDIO_MESSAGES_EN["studio.liveStatus.handoff.handed"], String(streaming))
})

function event(seq: number, kind: string, payload: Record<string, unknown>, wire: unknown = null) {
  return { recordedEvent: { runId: "run_1", seq, ts: `2026-11-20T12:00:0${seq}.000Z`, kind, payload }, position: seq, wire } as never
}

const RUNNING = { status: "running", pendingApprovalIds: [], toolCalls: [], approvals: [] } as never

test("only the agent's own output confirms it; the app's launch report does not", () => {
  const state = createCodevalancheChatPresentationState({})
  state.apply(event(1, "tool.requested", { toolCallId: "external_1" }))
  state.apply(event(2, "tool.started", { toolCallId: "external_1" }))
  state.apply(event(3, "tool.stdout", { toolCallId: "external_1", chunk: "{}" }, { format: CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT }))
  assert.equal(state.snapshot(RUNNING).answeredTools.has("external_1"), false)
  state.apply(event(4, "tool.stdout", { toolCallId: "external_1", chunk: "hello" }, { format: "codevalanche.harness_semantic_event.v1" }))
  assert.equal(state.snapshot(RUNNING).answeredTools.has("external_1"), true)
})

test("each step comes from the agent launch's own journal state", () => {
  const none = new Set<string>()
  assert.equal(readCodevalancheAgentHandoff(null, none), null)
  assert.equal(readCodevalancheAgentHandoff({ toolCallId: "external_1", status: "requested" }, none), "received")
  assert.equal(readCodevalancheAgentHandoff({ toolCallId: "external_1", status: "running" }, none), "handed")
  assert.equal(readCodevalancheAgentHandoff({ toolCallId: "external_1", status: "running" }, new Set(["external_1"])), "confirmed")
})
