// 10 Dec 2026 (Maintainer: mid-run messages for every agent that can take one): Pi owns a
// native operation for a message typed while it works (RPC `steer`, delivered after the
// tools in flight, before its next model call). The composer must offer "the agent reads
// it at the next step" for Pi as it does for Claude Code and Codex, and Pi's own record
// of reading it must count as "Read by the agent". Agents without such an operation
// (Gemini CLI headless, ACP, DeepSeek, OpenCode, Muse) keep queueing, honestly.
import assert from "node:assert/strict"
import test from "node:test"
import {
  resolveCodevalancheComposerFollowUpCapabilityForHarness,
  resolveCodevalancheHarnessLiveInputCapability,
  listCodevalancheHarnessesWithNativeSteering,
} from "../../lib/ai/codevalancheHarnessRegistry.ts"
import { readCodevalancheHarnessSteerPickedUp } from "../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import { probeCodevalancheHarnessLiveFollowUpRun } from "../../lib/ai/codevalancheHarnessRuntimeAdapterObserver.ts"

test("Pi: a message sent while it works goes into the running turn", () => {
  const capability = resolveCodevalancheComposerFollowUpCapabilityForHarness("pi", "steer")
  assert.equal(capability.steerSupported, true)
  assert.equal(capability.effectiveBehavior, "steer")
  assert.deepEqual(resolveCodevalancheHarnessLiveInputCapability("pi"), { steer: true, steerAttachments: false, steerNow: false })
  assert.ok(listCodevalancheHarnessesWithNativeSteering().some((harness) => harness.id === "pi"))
})

test("agents without a native mid-run operation keep the queue", () => {
  for (const harnessId of ["gemini-cli", "acp", "deepseek-harness", "opencode", "muse", "grok"]) {
    const capability = resolveCodevalancheComposerFollowUpCapabilityForHarness(harnessId, "steer")
    assert.equal(capability.steerSupported, false, harnessId)
    assert.equal(capability.effectiveBehavior, "queue", harnessId)
  }
  for (const harnessId of ["claude-code", "codex"]) {
    assert.equal(resolveCodevalancheComposerFollowUpCapabilityForHarness(harnessId, "steer").steerSupported, true, harnessId)
  }
})

test("Pi's record of reading the steered message counts as read", () => {
  const line = JSON.stringify({ format: "codevalanche.harness_steer_picked_up.v1", source: "pi_cli", runId: "run-1", messageId: "m1",
    deliveredTurnId: null, turnId: null, sameTurn: true, evidence: { kind: "native_user_message_replay" }, pickedUpAt: "2026-12-10T17:00:00Z" })
  const pickup = readCodevalancheHarnessSteerPickedUp(line)
  assert.equal(pickup?.source, "pi_cli")
  assert.equal(pickup?.messageId, "m1")
  assert.equal(pickup?.sameTurn, true)
})

test("the Node-side liveness probe still answers not_live, never unknown, with Pi listed", async () => {
  assert.equal(await probeCodevalancheHarnessLiveFollowUpRun("run-that-does-not-exist"), "not_live")
})
