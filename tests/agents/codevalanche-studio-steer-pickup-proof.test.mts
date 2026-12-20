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
import { createClaudeCliStreamCollector } from "../../compat/motor-node/retained-claude/lib/desktop/claudeCliStreamCollector.ts"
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

// ------------------------------------------------- collector, on real frames

/**
 * The frame SHAPES below were captured from Claude Code 2.1.247 driven against
 * a hermetic Messages API (scratchpad harness, reproduced in
 * WORKER3-STEER-PICKUP-BOOT-20260903.md): one turn, a tool_use assistant
 * message, a steer written to stdin while the tool ran, then a second
 * assistant message and a single terminal result. That capture is the whole
 * reason this file exists, so the collector is exercised against it rather
 * than against invented frames.
 */
const REAL_SESSION_ID = "be49de62-4fdc-4972-b76f-7fa632f190a2"

function claudeFrames() {
  return {
    init: JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: REAL_SESSION_ID,
      model: "fake-local",
    }),
    toolUse: JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      session_id: REAL_SESSION_ID,
      message: {
        id: "msg_1",
        role: "assistant",
        model: "fake-local",
        content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "sleep 12" } }],
      },
    }),
    childText: JSON.stringify({
      type: "assistant",
      parent_tool_use_id: "toolu_1",
      session_id: REAL_SESSION_ID,
      message: { id: "msg_child", role: "assistant", model: "fake-local", content: [{ type: "text", text: "child chatter" }] },
    }),
    answer: JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      session_id: REAL_SESSION_ID,
      message: { id: "msg_2", role: "assistant", model: "fake-local", content: [{ type: "text", text: "PICKED_UP" }] },
    }),
    result: JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 2,
      session_id: REAL_SESSION_ID,
      result: "PICKED_UP",
    }),
  }
}

test("the collector reports a same-turn pickup on the answer that follows the write", () => {
  const frames = claudeFrames()
  const pickups: unknown[] = []
  const collector = createClaudeCliStreamCollector(
    { started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {} },
    { onSteerPickedUp: (pickup) => pickups.push(pickup) },
  )

  collector.ingestStdout(`${frames.init}\n`)
  collector.ingestStdout(`${frames.toolUse}\n`)
  // The tool is running: this is the window in which the user types, and the
  // window the captured CLI run wrote into.
  assert.equal(collector.getActiveTurnId(), `${REAL_SESSION_ID}#1`)
  collector.noteSteerDelivered("m-1")
  assert.deepEqual(pickups, [], "delivery alone is never a pickup")

  // A SUBAGENT talking does not vouch for the main turn.
  collector.ingestStdout(`${frames.childText}\n`)
  assert.deepEqual(pickups, [], "a nested child message must not claim the pickup")

  collector.ingestStdout(`${frames.answer}\n`)
  assert.equal(pickups.length, 1, "the turn's own next answer is the pickup")
  assert.deepEqual(pickups[0], {
    messageId: "m-1",
    deliveredTurnId: `${REAL_SESSION_ID}#1`,
    turnId: `${REAL_SESSION_ID}#1`,
    sameTurn: true,
    outputsAfterDelivery: 1,
  })

  collector.ingestStdout(`${frames.result}\n`)
  assert.equal(pickups.length, 1, "the terminal result must not re-report a pickup")
  assert.equal(collector.getTurnCount(), 1)
  assert.equal(
    collector.getActiveTurnId(),
    `${REAL_SESSION_ID}#2`,
    "after a result the in-flight turn is the next one",
  )
})

test("a steer written after the turn's last answer is reported as a next-turn pickup", () => {
  const frames = claudeFrames()
  const pickups: { sameTurn: boolean; deliveredTurnId: string | null; turnId: string | null }[] = []
  const collector = createClaudeCliStreamCollector(
    { started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {} },
    {
      // "continue" keeps the session alive for a second turn, which is what the
      // provider does while a follow-up is outstanding.
      onTurnResult: () => "continue",
      onSteerPickedUp: (pickup) => pickups.push(pickup),
    },
  )

  collector.ingestStdout(`${frames.init}\n`)
  collector.ingestStdout(`${frames.answer}\n`)
  // The write loses the race: it lands after the model has already produced the
  // turn's final output, so nothing in turn 1 can have read it.
  collector.noteSteerDelivered("m-late")
  collector.ingestStdout(`${frames.result}\n`)
  assert.deepEqual(pickups, [], "a turn that produced nothing after the write must not claim it")

  collector.ingestStdout(`${frames.answer}\n`)
  assert.equal(pickups.length, 1)
  assert.equal(pickups[0].sameTurn, false)
  assert.equal(pickups[0].deliveredTurnId, `${REAL_SESSION_ID}#1`)
  assert.equal(pickups[0].turnId, `${REAL_SESSION_ID}#2`)
})

test("a collector with no pickup listener still parses the same stream", () => {
  const frames = claudeFrames()
  const collector = createClaudeCliStreamCollector(
    { started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {} },
  )
  collector.ingestStdout(`${frames.init}\n`)
  collector.ingestStdout(`${frames.answer}\n`)
  collector.noteSteerDelivered("m-1")
  collector.ingestStdout(`${frames.result}\n`)
  assert.equal(collector.getTurnCount(), 1)
  assert.equal(collector.hasTerminalResult(), true)
})
