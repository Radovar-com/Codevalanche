import "./_helpers/codevalancheTestSandboxIsolate.mts"

/**
 * W2-H48 (3.iv) — CAN THE USER SEE THE QUESTION?
 *
 * On 2026-09-13, run `run_421_857b1fe2`, Qwen3.8-27B finally produced the
 * right tool call after ten minutes:
 *
 *     powershell -Command "Set-Content -Path notes-a.txt -Value 'alpha' -Encoding ascii"
 *
 * Codex raised `item/commandExecution/requestApproval`, the product emitted
 * `approval.requested` (scope `terminal.exec`, grant `ask`, boundary
 * `provider`, approvalId `native_codex_run_421_…_0`, and NO `policyRef`), the
 * thread went to `waitingOnApproval` — and thirty-eight seconds later the user
 * pressed Stop. The journal cannot say whether the approval card was on screen
 * during those thirty-eight seconds, because what Studio was showing was the
 * transport banner: "Harness retrying: stream disconnected before completion".
 *
 * So the question is answered here, on the exact event shape that run
 * produced: the projection carries the approval, the timeline builds a card
 * from it, and the card is there WHETHER OR NOT a transport banner is up —
 * because the two are different surfaces and a question the model is blocked
 * on may never be hidden behind a status line.
 */

import assert from "node:assert/strict"
import test from "node:test"

import {
  createEmptyCodevalancheAgentRunState,
  reduceCodevalancheAgentRunState,
} from "../lib/agent/codevalancheAgentRunStateReducer.ts"
import { buildCodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { buildCodevalancheResponseTimelineParts } from "../app/studio/_components/codevalancheResponseTimelineModel.ts"
import {
  applyAgentChatHarnessTelemetryEvent,
  createAgentChatHarnessTelemetry,
  decorateDesktopProtocolRunningStatusLabel,
} from "../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { buildCodevalancheHarnessTransportErrorEnvelope } from "../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"

const RUN_ID = "run_421_857b1fe2-b666-4566-84b3-a45f894576d4"
const APPROVAL_ID = `native_codex_${RUN_ID}_0`
const COMMAND = "powershell -Command \"Set-Content -Path notes-a.txt -Value 'alpha' -Encoding ascii\""
const WORKSPACE = "C:\\Users\\dev\\Desktop\\SampleApp\\_build\\mandat-20260913\\s17\\proj-journey-web-app"

/** The journal that run really wrote, in the order it wrote it. */
function observedJournal(): CodevalancheAgentEvent[] {
  const event = (seq: number, kind: string, payload: unknown): CodevalancheAgentEvent => ({
    v: 1,
    runId: RUN_ID,
    seq,
    ts: new Date(Date.UTC(2026, 8, 13, 22, 14, seq)).toISOString(),
    kind,
    payloadV: 1,
    payload,
  } as unknown as CodevalancheAgentEvent)
  return [
    event(1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      permissionSnapshot: [],
      workspace: { id: "cws_test", rootRef: `local:${WORKSPACE}` },
    }),
    event(2, "tool.requested", {
      toolCallId: `external_${RUN_ID}`,
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      input: { workspaceRoot: WORKSPACE, selectedModelId: "creator-local:qwen3.8:27b" },
    }),
    event(3, "tool.started", { toolCallId: `external_${RUN_ID}`, capabilityId: "external_agent.run", providerId: "external-agent" }),
    // The shape observed on the wire: a native Codex request, no policyRef.
    event(4, "approval.requested", {
      approvalId: APPROVAL_ID,
      scope: "terminal.exec",
      grant: "ask",
      boundary: "provider",
      nativeRequest: {
        harnessId: "codex",
        method: "item/commandExecution/requestApproval",
        commandPreview: COMMAND,
        cwd: WORKSPACE,
      },
    }),
  ]
}

function project(events: readonly CodevalancheAgentEvent[]) {
  let state = createEmptyCodevalancheAgentRunState()
  for (const event of events) state = reduceCodevalancheAgentRunState(state, event)
  return { state, projection: buildCodevalancheAgentStudioProjection({ state, events: [...events] }) }
}

test("a native Codex approval with no policyRef still reaches the Studio projection", () => {
  const { state, projection } = project(observedJournal())
  assert.equal(state.status, "waiting_approval")
  assert.deepEqual(state.pendingApprovalIds, [APPROVAL_ID])
  const approval = projection.pendingApproval
  assert.ok(approval, "the run is blocked on a question the projection must carry")
  assert.equal(approval.approvalId, APPROVAL_ID)
  assert.equal(approval.scope, "terminal.exec")
  assert.equal(
    approval.commandPreview,
    COMMAND,
    "the user approves a concrete command, not an opaque scope",
  )
  assert.equal(approval.cwd, WORKSPACE)
})

test("the timeline builds an actionable card from it", () => {
  const { projection } = project(observedJournal())
  const parts = buildCodevalancheResponseTimelineParts({
    projection,
    runningElapsedMs: 38_000,
    showLiveStatus: true,
    runningReviewCompare: null,
    workspaceRevisionNotice: null,
  })
  const card = parts.find((part) => part.kind === "approval")
  assert.ok(card, `the approval card is in the timeline: ${parts.map((part) => part.kind).join(", ")}`)
  assert.equal(card.approvalId, APPROVAL_ID)
  assert.equal(card.commandPreview, COMMAND)
  assert.equal(card.remoteOnly, false, "it is answerable here, not only from a remote surface")
  // #56: the 13 Sep request carried no harness offer, so the card invents no "always" choice.
  assert.equal(card.allowAlways, null, "no session grant the harness did not offer")
})

test("the transport banner does not take the card's place", () => {
  // The run's OTHER surface at that moment: Codex had reconnected twice and
  // the working row was showing the reason. A status line and a blocking
  // question are different surfaces, and the one that needs an answer wins.
  const telemetry = createAgentChatHarnessTelemetry()
  applyAgentChatHarnessTelemetryEvent(telemetry, {
    kind: "tool.stdout",
    payload: {
      capabilityId: "external_agent.run",
      chunk: `${buildCodevalancheHarnessTransportErrorEnvelope({
        source: "codex_cli",
        retryable: true,
        attempt: 2,
        status: null,
        code: null,
        reason: "stream disconnected before completion: idle timeout waiting for SSE",
      })}\n`,
    },
  } as unknown as CodevalancheAgentEvent)
  assert.match(
    decorateDesktopProtocolRunningStatusLabel("Running desktop agent...", telemetry) ?? "",
    /The AI app \(Claude\/Codex\) is retrying/u,
    "the banner is up, exactly as it was on 2026-09-13",
  )

  const { projection } = project(observedJournal())
  const parts = buildCodevalancheResponseTimelineParts({
    projection,
    runningElapsedMs: 38_000,
    showLiveStatus: true,
    runningReviewCompare: null,
    workspaceRevisionNotice: null,
  })
  assert.ok(
    parts.some((part) => part.kind === "approval"),
    "the question is still on screen while the banner claims a retry",
  )
})
