import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { describeCodevalancheStudioFailureText } from "../../app/studio/_components/codevalancheStudioFailureMessage.ts"
import { formatAgentChatDesktopProtocolFailure } from "../../app/studio/_components/containers/agentChatDesktopProtocolLifecycle.ts"
import { describeCodevalancheStudioRunFailureDetail } from "../../app/studio/_components/codevalancheStudioRunFailureDetail.ts"
import { applyCodevalancheChatKernelEvent, createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheChatKernelState.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { translateCodevalancheStudio } from "../../lib/localization/codevalancheStudioLocalization.ts"

const reason = "claude_cli_not_signed_in"
const detail = { subscriptionStatus: "unconfirmed" }

test("an unconfirmed subscription check fails the turn without claiming the session expired", () => {
  const runId = "run_example"
  const state = { ...createEmptyCodevalancheChatKernelState(), runId }
  const recorded = [
    { kind: "tool.failed", payload: {
      toolCallId: "tool", capabilityId: "external_agent.run", providerId: "external-agent",
      error: { code: reason, detail },
    } },
    { kind: "run.failed", payload: { reason } },
  ]
  for (const [index, item] of recorded.entries()) {
    applyCodevalancheChatKernelEvent(state, JSON.parse(JSON.stringify({ runId, seq: index + 1, payloadV: 1, ...item })))
  }
  const projection = buildCodevalancheAgentStudioProjection({ state })
  assert.equal(projection.status, "failed")
  assert.equal(projection.failedReason, reason)
  assert.deepEqual(projection.failedDetail, detail)
  const expected = translateCodevalancheStudio("studio.onboarding.verify.failed.providerDegraded", { provider: "Claude Code" })
  assert.equal(expected, "Claude Code did not answer cleanly")
  assert.equal(describeCodevalancheStudioRunFailureDetail(projection.failedReason, projection.failedDetail), expected)
  const message = formatAgentChatDesktopProtocolFailure("unused", reason, projection.failedDetail, false)
  assert.equal(message, expected)
  assert.equal(describeCodevalancheStudioFailureText(message).sentence, expected)
})

test("old receipts and explicit authentication refusals keep their normal presentation", () => {
  const original = formatAgentChatDesktopProtocolFailure("unused", reason)
  assert.notEqual(original, translateCodevalancheStudio("studio.onboarding.verify.failed.providerDegraded", { provider: "Claude Code" }))
  const cases: Array<Record<string, string> | null> = [null, {}, { subscriptionStatus: "expired" }, { subscriptionStatus: "invalid" }]
  for (const other of cases) {
    assert.equal(describeCodevalancheStudioRunFailureDetail(reason, other), null)
    assert.equal(formatAgentChatDesktopProtocolFailure("unused", reason, other), original)
  }
  assert.equal(describeCodevalancheStudioRunFailureDetail("claude_cli_provider_unavailable", detail), null)
})
