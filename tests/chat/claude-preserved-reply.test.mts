import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { formatAgentChatDesktopProtocolFailure } from "../../app/studio/_components/containers/agentChatDesktopProtocolLifecycle.ts"

import { describeCodevalancheStudioRunFailureDetail } from "../../app/studio/_components/codevalancheStudioRunFailureDetail.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "../../lib/localization/codevalancheLocalizationRuntime.ts"

import { applyCodevalancheChatKernelEvent, createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheChatKernelState.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"

const reason = "claude_cli_executed_model_mismatch"
const detail = { requestedModel: "claude-fable-5", reportedModel: "claude-opus-4-8" }
let uiLocale = "en"
Object.assign(globalThis, { window: new EventTarget() })
installCodevalancheLocalizationSource(async () => ({ settings: { uiLocale, timeFormat: "24-hour" }, writable: true }) as never)

test("the restored refusal labels a separate provider reply without approving the change", async () => {
  const observedReply = "Museum hours:\n09:00 to 18:00."
  for (const tag of CODEVALANCHE_UI_LOCALE_TAGS) {
    await loadCodevalancheLocaleBundle(tag)
    uiLocale = tag
    await refreshCodevalancheLocalization({ invalidate: true })
    const runId = "run_example"
    const state = { ...createEmptyCodevalancheChatKernelState(), runId }
    const recorded = [
      { kind: "tool.failed", payload: {
        toolCallId: "tool", capabilityId: "external_agent.run", providerId: "external-agent",
        error: { code: reason, detail: { ...detail, observedReply } }, output: { assistantMessage: "First note." },
      } },
      { kind: "run.failed", payload: { reason } },
    ]
    for (const [index, item] of recorded.entries()) {
      applyCodevalancheChatKernelEvent(state, JSON.parse(JSON.stringify({ runId, seq: index + 1, payloadV: 1, ...item })))
    }
    const projection = buildCodevalancheAgentStudioProjection({ state })
    assert.equal(projection.status, "failed")
    assert.equal(projection.failedDetail?.observedReply, observedReply)
    const shown = describeCodevalancheStudioRunFailureDetail(projection.failedReason, projection.failedDetail)
    const normal = describeCodevalancheStudioRunFailureDetail(reason, detail)
    assert.ok(shown && normal && shown.startsWith(normal), tag)
    assert.equal(shown.split(observedReply).length, 2, tag)
    const label = shown.slice(normal.length, shown.indexOf(observedReply)).trim()
    assert.ok(label.includes(detail.reportedModel), tag)
    if (tag === "ro") assert.equal(label, "Text neconfirmat de la claude-opus-4-8")
    if (tag === "en") assert.equal(label, "Unconfirmed text from claude-opus-4-8")
    assert.equal(formatAgentChatDesktopProtocolFailure("unused", reason, projection.failedDetail, false), shown)
  }
})

test("a reply is not disclosed under unrelated reasons or malformed labels", () => {
  const observedReply = "Detached answer"
  for (const code of ["claude_cli_external_agent_failed", "claude_cli_session_id_mismatch", "other"]) {
    assert.equal(describeCodevalancheStudioRunFailureDetail(code, { ...detail, observedReply }),
      describeCodevalancheStudioRunFailureDetail(code, detail))
  }
  assert.equal(describeCodevalancheStudioRunFailureDetail(reason, { ...detail, reportedModel: " ", observedReply }), null)
})
