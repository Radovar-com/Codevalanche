import { NativeRunBindingSchema } from "../../../../lib/agent/codevalancheAgentNativeSettlementContract.ts"
import type { CodevalancheAgentApprovalPayload, CodevalancheAgentEvent, CodevalancheAgentRunStartedPayload } from "../../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjectionTypes.ts"
import { resolveAgentChatDesktopRunStartedAtMs } from "./agentChatDesktopRunReattachment.ts"
import {
  buildDesktopProtocolRunningStatusLabelFromAgentEvent,
  readCodevalancheDesktopAssistantDeltaFromEvent,
} from "./agentChatRunEventHandlers.ts"

/**
 * Q51 — a run this view only WATCHES shows its real age and what it is doing.
 *
 * Measured on 0.2.7811 (25 Sep 2026, run d6b58de3…): the owner sent a prompt,
 * went to New task two seconds later and came back while the run was still
 * working. The conversation showed "Working · 0s / Thinking…" and then
 * "Starting workspace run 0s", stuck, while the run finished 30 s later.
 *
 * Coming back mounts a fresh container: its chat state has no pending prompt,
 * no start time and no label, because those are written only by the stream of
 * the lifecycle that SENT the turn (`agentChatDesktopProtocolRunLifecycle.ts`).
 * The view re-attaches to the run through the projection poll
 * (`refreshActiveDesktopAgentRun`, every 5 s), which reads the run's durable
 * events — they carry the run's own start (`run.started`) and its latest
 * activity. This module turns those events into the row's clock and label, so
 * a watched run reads like an attached one. It never runs while a lifecycle on
 * this screen owns the run: that one's stream is the better witness.
 */
type AgentChatWatchedRunEvidence = Readonly<{
  runId: string
  /** The run's own start, from its `run.started` event. */
  startedAt: string | null
  /** What the run did last, in the words the attached stream uses. */
  label: string | null
  approvalLabel?: string
}>

export function hasNativeWatchedTextSend(runId: string, start: CodevalancheAgentEvent | undefined): boolean {
  if (start?.kind !== "run.started" || start.runId !== runId || start.seq !== 1) return false
  const payload = start.payload as CodevalancheAgentRunStartedPayload | null
  if (payload?.studioTextSend !== true) return false
  const binding = NativeRunBindingSchema.safeParse(payload.nativeRunBinding)
  return binding.success && binding.data.runId === runId
}

export function readAgentChatWatchedRunEvidence(input: {
  runId: string
  events: readonly CodevalancheAgentEvent[]
  projection?: CodevalancheAgentStudioProjection
}): AgentChatWatchedRunEvidence {
  const runId = input.runId.trim()
  const projection = input.projection
  const nativeText = projection?.runId === runId && projection.nativeRunStatus && hasNativeWatchedTextSend(runId, input.events[0])
  let startedAt: string | null = null
  let label: string | null = null
  let approvalLabel: string | undefined
  if (nativeText && projection.nativeRunStatus === "waiting_approval") {
    for (const approval of [projection.pendingApproval, projection.pendingRemoteApproval]) {
      if (!approval?.expectedRequestRevision) continue
      const event = input.events[approval.expectedRequestRevision - 1]
      if (event?.kind !== "approval.requested" || event.runId !== runId || event.seq !== approval.expectedRequestRevision
        || (event.payload as Partial<CodevalancheAgentApprovalPayload> | null)?.approvalId !== approval.approvalId) continue
      approvalLabel = buildDesktopProtocolRunningStatusLabelFromAgentEvent(event) ?? undefined
      if (approvalLabel) break
    }
  }
  for (const event of input.events) {
    if (event.runId !== runId) continue
    if (event.kind === "run.started" && typeof event.ts === "string" && event.ts.trim()) {
      startedAt = event.ts
      break
    }
  }
  for (let index = input.events.length - 1; index >= 0; index -= 1) {
    const event = input.events[index]!
    if (event.runId !== runId || (nativeText && event.kind === "approval.requested")) continue
    if (readCodevalancheDesktopAssistantDeltaFromEvent(event)?.text) {
      label = "Receiving response..."
      break
    }
    const eventLabel = buildDesktopProtocolRunningStatusLabelFromAgentEvent(event)
    if (eventLabel) {
      label = eventLabel
      break
    }
  }
  return { runId, startedAt, label, ...(approvalLabel ? { approvalLabel } : {}) }
}

export type AgentChatWatchedRunPresentation = Readonly<{
  /** True when the row should read the watched run's clock and label. */
  active: boolean
  elapsedMs: number | null
  label: string | null
  approvalLabel?: string
}>

const INACTIVE: AgentChatWatchedRunPresentation = { active: false, elapsedMs: null, label: null }

export function resolveAgentChatWatchedRunPresentation(input: {
  evidence: AgentChatWatchedRunEvidence | null
  /** The run the conversation shows. */
  projectionRunId: string | null | undefined
  /** The projection says that run is still going. */
  projectionRunning: boolean
  /** A lifecycle on this screen owns the run (its stream writes the row). */
  lifecycleAttached: boolean
  nowMs: number
}): AgentChatWatchedRunPresentation {
  const evidence = input.evidence
  const runId = (input.projectionRunId ?? "").trim()
  if (!evidence || !runId || evidence.runId !== runId) return INACTIVE
  if (!input.projectionRunning || input.lifecycleAttached) return INACTIVE
  const startedAtMs = resolveAgentChatDesktopRunStartedAtMs({
    serverStartedAt: evidence.startedAt,
    nowMs: input.nowMs,
    fallbackStartedAtMs: null,
  })
  return {
    active: true,
    elapsedMs: startedAtMs === null ? null : Math.max(0, input.nowMs - startedAtMs),
    label: evidence.label,
    ...(evidence.approvalLabel ? { approvalLabel: evidence.approvalLabel } : {}),
  }
}
