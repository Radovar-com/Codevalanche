import "../_helpers/codevalancheTestSandboxIsolate.mts"

/**
 * Steer PICKUP, as opposed to steer DELIVERY.
 *
 * `codevalanche.harness_steer_delivered.v1` records that the bytes reached the
 * child. It cannot tell "the model read it" from "the write landed in a pipe
 * nobody drained before the turn ended". This file covers the record that says
 * the message was CONSUMED, and the tracker that decides when that is true.
 *
 * The rule the tracker enforces is deliberately narrow: a steered message is
 * picked up by a turn only when that turn produced at least one model output
 * AFTER the message was delivered. A turn that ends without another output
 * cannot have acted on it, so the steer is carried to the next turn and the
 * record says `sameTurn: false` rather than claiming a pickup that did not
 * happen.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_HARNESS_STEER_PICKED_UP_FORMAT,
  buildCodevalancheHarnessSteerDeliveredEnvelope,
  buildCodevalancheHarnessSteerPickedUpEnvelope,
  createCodevalancheSteerPickupTracker,
  readCodevalancheHarnessSteerPickedUp,
} from "../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import {
  applyAgentChatHarnessTelemetryEvent,
  createAgentChatHarnessTelemetry,
  describeAgentChatSteerState,
  resetAgentChatHarnessTelemetryForRun,
} from "../../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

function stdoutEvent(chunk: string): CodevalancheAgentEvent {
  return { kind: "tool.stdout", payload: { chunk } } as unknown as CodevalancheAgentEvent
}

function runStdoutEvent(runId: string, chunk: string): CodevalancheAgentEvent {
  return { runId, kind: "tool.stdout", payload: { chunk } } as unknown as CodevalancheAgentEvent
}

// ---------------------------------------------------------------- envelope

test("a picked-up record round-trips with the turn it was consumed in", () => {
  const line = buildCodevalancheHarnessSteerPickedUpEnvelope({
    source: "claude_cli",
    runId: "run_1",
    messageId: "m-1",
    deliveredTurnId: "sess#1",
    turnId: "sess#1",
    sameTurn: true,
    evidence: { kind: "model_output_after_delivery", outputsAfterDelivery: 1 },
    pickedUpAt: "2026-09-03T05:35:56.732Z",
  })
  const parsed = readCodevalancheHarnessSteerPickedUp(line)
  assert.ok(parsed, "a well-formed picked-up envelope must read back")
  assert.equal(parsed.format, CODEVALANCHE_HARNESS_STEER_PICKED_UP_FORMAT)
  assert.equal(parsed.runId, "run_1")
  assert.equal(parsed.messageId, "m-1")
  assert.equal(parsed.turnId, "sess#1")
  assert.equal(parsed.deliveredTurnId, "sess#1")
  assert.equal(parsed.sameTurn, true)
  assert.deepEqual(parsed.evidence, { kind: "model_output_after_delivery", outputsAfterDelivery: 1 })
})

test("a picked-up record that cannot name the run, the message or the moment is refused", () => {
  const good = JSON.parse(buildCodevalancheHarnessSteerPickedUpEnvelope({
    source: "codex_cli",
    runId: "run_1",
    messageId: "m-1",
    deliveredTurnId: "t1",
    turnId: "t1",
    sameTurn: true,
    evidence: { kind: "model_output_after_delivery", outputsAfterDelivery: 1 },
  }))
  for (const missing of ["runId", "messageId", "pickedUpAt"]) {
    const broken = { ...good, [missing]: "" }
    assert.equal(
      readCodevalancheHarnessSteerPickedUp(JSON.stringify(broken)),
      null,
      `a record without ${missing} proves nothing and must not read back`,
    )
  }
  assert.equal(
    readCodevalancheHarnessSteerPickedUp(JSON.stringify({ ...good, source: "some_other_cli" })),
    null,
    "an unknown harness source must not read back",
  )
  assert.equal(readCodevalancheHarnessSteerPickedUp("not json"), null)
})

// ----------------------------------------------------------------- tracker

test("the first model output after the write is the pickup, and it is same-turn", () => {
  const tracker = createCodevalancheSteerPickupTracker()
  tracker.noteDelivered({ messageId: "m-1", turnId: "sess#1" })
  const picked = tracker.noteModelOutput({ turnId: "sess#1" })
  assert.equal(picked.length, 1)
  assert.equal(picked[0].messageId, "m-1")
  assert.equal(picked[0].sameTurn, true)
  assert.equal(picked[0].turnId, "sess#1")
  assert.equal(picked[0].deliveredTurnId, "sess#1")
  assert.equal(picked[0].outputsAfterDelivery, 1)
  assert.equal(tracker.pendingCount(), 0)
})

test("a turn that ended without another output does not claim the steer", () => {
  const tracker = createCodevalancheSteerPickupTracker()
  tracker.noteDelivered({ messageId: "m-1", turnId: "sess#1" })
  tracker.noteTurnEnded()
  assert.equal(tracker.pendingCount(), 1, "the steer is still owed a pickup")

  const picked = tracker.noteModelOutput({ turnId: "sess#2" })
  assert.equal(picked.length, 1)
  assert.equal(picked[0].sameTurn, false, "a next-turn pickup must not be reported as same-turn")
  assert.equal(picked[0].deliveredTurnId, "sess#1")
  assert.equal(picked[0].turnId, "sess#2")
})

test("a turn boundary makes even a matching turn id report next-turn", () => {
  // Defensive: two turns could carry the same id only through a harness bug,
  // but the record must still not upgrade itself to a same-turn claim.
  const tracker = createCodevalancheSteerPickupTracker()
  tracker.noteDelivered({ messageId: "m-1", turnId: "t" })
  tracker.noteTurnEnded()
  assert.equal(tracker.noteModelOutput({ turnId: "t" })[0].sameTurn, false)
})

test("an unidentified turn never compares equal to another unidentified turn", () => {
  const tracker = createCodevalancheSteerPickupTracker()
  tracker.noteDelivered({ messageId: "m-1", turnId: null })
  assert.equal(tracker.noteModelOutput({ turnId: null })[0].sameTurn, false)
})

test("two steers delivered in one turn are both reported once, in order", () => {
  const tracker = createCodevalancheSteerPickupTracker()
  tracker.noteDelivered({ messageId: "m-1", turnId: "t" })
  tracker.noteDelivered({ messageId: "m-2", turnId: "t" })
  const picked = tracker.noteModelOutput({ turnId: "t" })
  assert.deepEqual(picked.map((entry) => entry.messageId), ["m-1", "m-2"])
  assert.deepEqual(tracker.noteModelOutput({ turnId: "t" }), [], "a reported steer is never reported twice")
})

test("the same message id delivered twice is tracked once", () => {
  const tracker = createCodevalancheSteerPickupTracker()
  tracker.noteDelivered({ messageId: "m-1", turnId: "t" })
  tracker.noteDelivered({ messageId: "m-1", turnId: "t" })
  assert.equal(tracker.pendingCount(), 1)
  assert.equal(tracker.noteModelOutput({ turnId: "t" }).length, 1)
})

// -------------------------------------------------------------- projection

test("the composer transcript shows a steer as steering, then as picked up", () => {
  const telemetry = createAgentChatHarnessTelemetry()
  assert.deepEqual(telemetry.steers, [])

  const delivered = applyAgentChatHarnessTelemetryEvent(
    telemetry,
    stdoutEvent(`${JSON.stringify({
      format: "codevalanche.harness_steer_delivered.v1",
      source: "claude_cli",
      runId: "run_1",
      messageId: "m-1",
      turnId: "sess#1",
      deliveredAt: "2026-09-03T05:35:50.000Z",
    })}\n`),
  )
  assert.equal(delivered, true, "a delivered envelope must change the projection")
  assert.equal(telemetry.steers.length, 1)
  assert.equal(telemetry.steers[0].messageId, "m-1")
  assert.equal(telemetry.steers[0].state, "steering")
  assert.equal(describeAgentChatSteerState(telemetry.steers[0]), "Steering")

  const pickedUp = applyAgentChatHarnessTelemetryEvent(
    telemetry,
    stdoutEvent(buildCodevalancheHarnessSteerPickedUpEnvelope({
      source: "claude_cli",
      runId: "run_1",
      messageId: "m-1",
      deliveredTurnId: "sess#1",
      turnId: "sess#1",
      sameTurn: true,
      evidence: { kind: "model_output_after_delivery", outputsAfterDelivery: 1 },
      pickedUpAt: "2026-09-03T05:35:56.732Z",
    })),
  )
  assert.equal(pickedUp, true)
  assert.equal(telemetry.steers.length, 1, "pickup updates the existing entry rather than adding one")
  assert.equal(telemetry.steers[0].state, "picked_up")
  assert.equal(telemetry.steers[0].pickedUpAt, "2026-09-03T05:35:56.732Z")
  assert.equal(describeAgentChatSteerState(telemetry.steers[0]), "Picked up in this turn")
})

test("a message given back unread is no longer one the agent will read", () => {
  const telemetry = createAgentChatHarnessTelemetry()
  const say = (what: string, messageId: string) => applyAgentChatHarnessTelemetryEvent(telemetry, stdoutEvent(`${JSON.stringify({
    format: `codevalanche.harness_steer_${what}.v1`, source: "claude_cli", runId: "run_1", messageId, turnId: "sess#1",
    deliveredAt: "2026-12-29T14:00:00.000Z", withdrawnAt: "2026-12-29T14:00:01.000Z",
  })}\n`))
  say("delivered", "m-1")
  say("delivered", "m-2")
  assert.equal(say("withdrawn", "m-1"), true)
  assert.deepEqual(telemetry.steers.map(({ messageId }) => messageId), ["m-2"])
  assert.equal(say("withdrawn", "m-1"), false, "the second record of the same withdrawal changes nothing")
})

test("a pickup that arrives for an unseen delivery still lands in the transcript", () => {
  const telemetry = createAgentChatHarnessTelemetry()
  applyAgentChatHarnessTelemetryEvent(
    telemetry,
    stdoutEvent(buildCodevalancheHarnessSteerPickedUpEnvelope({
      source: "codex_cli",
      runId: "run_1",
      messageId: "m-9",
      deliveredTurnId: "t1",
      turnId: "t2",
      sameTurn: false,
      evidence: { kind: "model_output_after_delivery", outputsAfterDelivery: 2 },
    })),
  )
  assert.equal(telemetry.steers.length, 1)
  assert.equal(telemetry.steers[0].state, "picked_up")
  assert.equal(telemetry.steers[0].sameTurn, false)
  assert.equal(describeAgentChatSteerState(telemetry.steers[0]), "Picked up in the next turn")
})

test("B02: a late old-run pickup with the same client id cannot overwrite the current run receipt", () => {
  const telemetry = createAgentChatHarnessTelemetry()
  const currentRun = "run_current"
  const oldRun = "run_old"
  const sharedClientMessageId = "client-reused-by-fixture"

  resetAgentChatHarnessTelemetryForRun(telemetry, currentRun)
  applyAgentChatHarnessTelemetryEvent(telemetry, runStdoutEvent(currentRun, `${buildCodevalancheHarnessSteerDeliveredEnvelope({
    source: "codex_cli", runId: currentRun, messageId: sharedClientMessageId, turnId: "turn-current",
  })}\n`))
  assert.deepEqual(telemetry.steers.map((steer) => [steer.runId, steer.messageId, steer.state]), [
    [currentRun, sharedClientMessageId, "steering"],
  ])

  // Cancellation/restart can leave one final old stream event in flight. Its
  // exact envelope identity must create/update the old receipt only.
  resetAgentChatHarnessTelemetryForRun(telemetry, oldRun)
  applyAgentChatHarnessTelemetryEvent(telemetry, runStdoutEvent(oldRun, `${buildCodevalancheHarnessSteerPickedUpEnvelope({
    source: "codex_cli", runId: oldRun, messageId: sharedClientMessageId,
    deliveredTurnId: "turn-old", turnId: "turn-old", sameTurn: true,
    evidence: { kind: "model_output_after_delivery", outputsAfterDelivery: 1 },
    pickedUpAt: "2026-10-08T17:00:00.000Z",
  })}\n`))

  resetAgentChatHarnessTelemetryForRun(telemetry, currentRun)
  applyAgentChatHarnessTelemetryEvent(telemetry, runStdoutEvent(currentRun, `${buildCodevalancheHarnessSteerPickedUpEnvelope({
    source: "codex_cli", runId: currentRun, messageId: sharedClientMessageId,
    deliveredTurnId: "turn-current", turnId: "turn-current", sameTurn: true,
    evidence: { kind: "model_output_after_delivery", outputsAfterDelivery: 1 },
    pickedUpAt: "2026-10-08T17:00:01.000Z",
  })}\n`))

  assert.equal(telemetry.steers.length, 2, "run identity separates receipts even when client message ids collide")
  assert.deepEqual(telemetry.steers.map((steer) => [steer.runId, steer.state, steer.sameTurn]), [
    [currentRun, "picked_up", true],
    [oldRun, "picked_up", true],
  ])
})
