import assert from "node:assert/strict"
import test from "node:test"
import {
  applyAgentChatHarnessTelemetryEvent,
  createAgentChatHarnessTelemetry,
  decorateDesktopProtocolRunningStatusLabel,
} from "../../lib/agent/codevalancheChatLiveState.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"

const line = (seq: number, value: unknown) => ({
  v: 1, runId: "run_automation_1", seq, ts: "2026-12-23T22:00:00.000Z", kind: "tool.stdout", payloadV: 1,
  payload: { capabilityId: "external_agent.run", chunk: `${JSON.stringify(value)}\n` },
}) as CodevalancheAgentEvent

// `automation_envelope` in desktop/native/rust/codevalanche-agent-runtime/src/provider_routes/harness_telemetry.rs
const waits = { format: "codevalanche.harness_waiting.v1", source: "claude_cli", phase: "automation", elapsedMs: 0 }

test("an answered automation says why it does not go on yet, until its agent speaks again", () => {
  const telemetry = createAgentChatHarnessTelemetry()
  const label = () => decorateDesktopProtocolRunningStatusLabel("Running desktop agent", telemetry)
  assert.equal(label(), "Running desktop agent")
  applyAgentChatHarnessTelemetryEvent(telemetry, line(1, waits))
  assert.equal(label(), CODEVALANCHE_STUDIO_MESSAGES_EN["studio.run.answerWaitsForAutomation"])
  applyAgentChatHarnessTelemetryEvent(telemetry, line(2, { type: "assistant", message: {} }))
  assert.equal(label(), "Running desktop agent")
})
