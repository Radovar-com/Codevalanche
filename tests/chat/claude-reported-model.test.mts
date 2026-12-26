import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { formatAgentChatDesktopProtocolFailure } from "../../app/studio/_components/containers/agentChatDesktopProtocolLifecycle.ts"
import { keepAgentChatDesktopFailedTurn } from "../../app/studio/_components/containers/agentChatRunLifecycleEntries.ts"
import { settleAgentChatDesktopFailedDraft } from "../../app/studio/_components/containers/agentChatFailedDraftSettlement.ts"
import { describeCodevalancheStudioRunFailureDetail } from "../../app/studio/_components/codevalancheStudioRunFailureDetail.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "../../lib/localization/codevalancheLocalizationRuntime.ts"

import { applyCodevalancheChatKernelEvent, createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheChatKernelState.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { buildCodevalancheRunStatusAnnouncement } from "../../app/studio/_components/codevalancheStudioRunStatusAnnouncement.ts"

const reason = "claude_cli_executed_model_mismatch"
const detail = { requestedModel: "claude-fable-5", reportedModel: "claude-opus-4-8" }
let uiLocale = "en"
Object.assign(globalThis, { window: new EventTarget() })
installCodevalancheLocalizationSource(async () => ({ settings: { uiLocale, timeFormat: "24-hour" }, writable: true }) as never)

test("the failure shown for an admitted turn distinguishes the requested and reported models", async () => {
  for (const tag of CODEVALANCHE_UI_LOCALE_TAGS) {
    await loadCodevalancheLocaleBundle(tag)
    uiLocale = tag
    await refreshCodevalancheLocalization({ invalidate: true })
    const shown = formatAgentChatDesktopProtocolFailure("unused", reason, detail, false)
    assert.ok(shown.includes(detail.requestedModel) && shown.includes(detail.reportedModel), tag)
    assert.doesNotMatch(shown, /[{}]|unused|claude_cli_/u)
    if (tag === "ro") assert.equal(shown, "Ai cerut claude-fable-5. Claude a semnalat claude-opus-4-8. Schimbarea nu a fost confirmată.")
    if (tag === "en") assert.equal(shown, "You requested claude-fable-5. Claude reported claude-opus-4-8. The switch was not confirmed.")
    const automatic = formatAgentChatDesktopProtocolFailure("unused", "claude_cli_external_agent_failed", {
      ...detail, requestedModel: "default",
    }, false)
    assert.ok(automatic.includes(detail.reportedModel), tag)
    assert.doesNotMatch(automatic, /codevalanche-harness-default|\{requested\}/u)
  }
})

test("other errors and invalid model labels keep the normal failure path", () => {
  assert.equal(describeCodevalancheStudioRunFailureDetail("claude_cli_session_id_mismatch", detail), null)
  assert.equal(describeCodevalancheStudioRunFailureDetail(reason, undefined), null)
  for (const reportedModel of ["", "model\nnotice", detail.requestedModel, "<synthetic>", "not a model"]) {
    assert.equal(describeCodevalancheStudioRunFailureDetail(reason, { ...detail, reportedModel }), null)
  }
})

test("an admitted failed turn keeps its request and only the text already shown", () => {
  const prompt = "Describe the circle."
  const draft = { id: "draft", body: prompt, modelId: detail.requestedModel, attachments: [], createdAt: "2026-01-01T00:00:00Z" } as never
  const runContext = { conversationKey: "conversation" } as never
  for (const prefix of ["", "The circle is red."]) {
    const entries: { role: string, body: string, runId: string }[] = []
    const actions: string[] = []
    const ports = {
      dispatchChatActionForConversation: (_: string, action: { entries: typeof entries }) => entries.push(...action.entries),
      clearSubmittedComposerDraft: () => actions.push("clear"),
      restoreSubmittedDraftToComposer: () => actions.push("restore"),
    } as never
    keepAgentChatDesktopFailedTurn(ports, {
      runContext, draft, entryIds: { userEntryId: "user", assistantEntryId: "assistant" },
      streamedAssistantBody: prefix, assistantCreatedAt: "2026-01-01T00:00:01Z", runId: "run_example",
    })
    settleAgentChatDesktopFailedDraft(ports, draft, runContext, "run_example")
    const expected = [["user", prompt, "run_example"]]
    if (prefix) expected.push(["assistant", prefix, "run_example"])
    assert.deepEqual(entries.map(e => [e.role, e.body, e.runId]), expected)
    assert.deepEqual(actions, ["clear"])
  }
})


test("replaying a failed turn announces the same refusal and forgets labels for a different cause", async () => {
  await loadCodevalancheLocaleBundle("ro")
  uiLocale = "ro"
  await refreshCodevalancheLocalization({ invalidate: true })
  const runId = "run_example"
  for (const finalReason of [reason, "claude_cli_session_id_mismatch"]) {
    const state = { ...createEmptyCodevalancheChatKernelState(), runId }
    const recorded = [
      { kind: "tool.failed", payload: {
        toolCallId: "tool", capabilityId: "external_agent.run", providerId: "external-agent",
        error: { code: reason, detail }, output: { assistantMessage: "The circle is red." },
      } },
      { kind: "run.failed", payload: { reason: finalReason } },
    ]
    for (const [index, item] of recorded.entries()) {
      const event = JSON.parse(JSON.stringify({ runId, seq: index + 1, payloadV: 1, ...item }))
      applyCodevalancheChatKernelEvent(state, event)
    }
    const projection = buildCodevalancheAgentStudioProjection({ state })
    assert.equal(projection.status, "failed")
    assert.equal(projection.failedReason, finalReason)
    const announcement = buildCodevalancheRunStatusAnnouncement({
      projection, isRunningAgent: false, runningStatusLabel: "",
    })
    assert.equal(announcement?.urgency, "assertive")
    if (finalReason === reason) {
      assert.deepEqual(projection.failedDetail, detail)
      assert.ok(announcement?.message.includes("Ai cerut claude-fable-5. Claude a semnalat claude-opus-4-8. Schimbarea nu a fost confirmată."))
    } else {
      assert.ok(!projection.failedDetail)
      assert.doesNotMatch(announcement?.message ?? "", /claude-fable-5|claude-opus-4-8/u)
    }
  }
})
