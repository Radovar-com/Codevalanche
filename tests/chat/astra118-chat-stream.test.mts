import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  applyAgentChatDesktopProtocolStreamEvent,
  applyAgentChatHarnessTelemetryEvent,
  createAgentChatHarnessTelemetry,
} from "../../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import type { StudioAction, StudioChatState } from "../../app/studio/_state/studioReducer.ts"
import { decodeCodevalancheAgentChatOutputLine, decodeCodevalancheAgentChatStreamEvent } from "../../lib/agent/codevalancheAgentChatStreamEvent.ts"
import {
  readCodevalancheHarnessBackgroundWork,
  readCodevalancheHarnessGenerationSpeed,
  readCodevalancheHarnessSteerDelivered,
  readCodevalancheHarnessSteerPickedUp,
  readCodevalancheHarnessTransportError,
  readCodevalancheHarnessWaiting,
} from "../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import { parseCodevalancheAssistantDeltaLine } from "../../lib/agent/codevalancheAgentRunAnswerText.ts"
import { readAgentChatSteerSignal } from "../../app/studio/_components/containers/agentChatSteerStreamBoundary.ts"

const at = "2026-10-26T12:00:00.000Z"
const json = (value: unknown) => JSON.stringify(value)
const delta = (text: unknown, itemId: unknown = "answer-1", done: unknown = false) => json({ format: "codevalanche.assistant_delta.v1", source: "claude_cli", text, itemId, done })
const delivered = { format: "codevalanche.harness_steer_delivered.v1", source: "claude_cli", runId: "run-1", messageId: "steer-1", turnId: "turn-1", deliveredAt: at }
const pickedUp = { format: "codevalanche.harness_steer_picked_up.v1", source: "claude_cli", runId: "run-1", messageId: "steer-1", deliveredTurnId: "turn-1", turnId: "turn-2", sameTurn: false, evidence: { kind: "native_user_message_replay" }, pickedUpAt: at }
const semantic = (eventType: string, raw: unknown, schema = "codevalanche.harness_semantic_event.v1") => json({ schema, harnessId: "codex", eventType, raw })
const plan = (activity: unknown, source = "claude_cli") => json({ format: "codevalanche.agent_plan.v1", source, planId: "plan-1", steps: [{ id: "one", title: "Check", state: "in_progress" }], currentStepId: "one", activity, updatedAt: at })
const waiting = json({ format: "codevalanche.harness_waiting.v1", source: "codex_cli", phase: "prefill", promptTokens: 123, elapsedMs: 2500 })
const transport = json({ format: "codevalanche.harness_transport_error.v1", source: "claude_cli", retryable: true, attempt: 2, status: 429, code: "rate_limit", reason: "Wait", provider: "Anthropic", maxAttempts: 5, retryDelayMs: 20000 })
const speed = json({ format: "codevalanche.harness_generation_speed.v1", source: "codex_cli", promptTokens: 10, promptMs: 100, predictedTokens: 20, predictedMs: 1000 })
const background = (state: string, id = "task-1") => json({ format: "codevalanche.harness_background_work.v1", source: "claude_cli", state, taskCount: 1, tasks: [{ id, description: "npm test" }] })
type Frame = { line?: string; kind?: string; marked?: boolean; runId?: string }
const scenarios: Array<{ name: string; frames: Frame[]; telemetry?: boolean }> = [
  { name: "assistant item seams and completion", frames: [{ line: delta("Hello") }, { line: delta(" world") }, { line: delta("Next", "answer-2") }, { line: delta("", "answer-2", true) }] },
  { name: "legacy and malformed delta fields", frames: [{ line: json({ format: "codevalanche.assistant_delta.v1", text: "legacy" }) }, { line: delta(7, 9, "true") }, { line: delta("", null) }] },
  { name: "retry recovery waiting and measured speed", frames: [{ line: transport }, { line: waiting }, { line: speed }, { line: delta("Recovered") }] },
  { name: "legacy transport optional fields", frames: [{ line: json({ format: "codevalanche.harness_transport_error.v1", source: "codex_cli", retryable: false, reason: "Stopped", status: "429", attempt: -1 }) }] },
  { name: "loading and invalid telemetry", frames: [{ line: json({ format: "codevalanche.harness_waiting.v1", source: "claude_cli", phase: "loading", modelLabel: "Local model", elapsedMs: 123 }) }, { line: json({ format: "codevalanche.harness_generation_speed.v1", source: "codex_cli", promptTokens: 1, promptMs: 1, predictedTokens: 2, predictedMs: 0 }) }, { line: json({ format: "codevalanche.harness_waiting.v1", source: "other", phase: "prefill", elapsedMs: 2 }) }] },
  { name: "background correlation and held work", frames: [{ line: background("foreground_command") }, { line: background("foreground_command_ended", "other") }, { line: background("foreground_command_ended") }, { line: background("held") }, { line: json(delivered) }, { line: background("released") }, { line: background("stopped") }, { line: speed }] },
  { name: "Claude plan activity starts and clears", frames: [{ line: plan({ kind: "run", target: "npm test" }) }, { line: plan(null) }, { line: plan({ kind: "read", target: "src/main.ts" }) }, { line: plan({ kind: "run", target: "npm test" }, "codex_app_server") }, { line: plan({ kind: "unknown" }) }] },
  { name: "Codex command lifecycle and marked evidence", frames: [{ line: semantic("item/started", { item: { id: "cmd-1", type: "commandExecution", command: "npm test", status: "inProgress" } }) }, { line: semantic("item/commandExecution/outputDelta", { itemId: "cmd-1", delta: "ok" }), kind: "evidence.added", marked: true }, { line: semantic("item/completed", { item: { id: "cmd-1", type: "command_execution", command: "npm test", status: "declined" } }) }, { line: semantic("item/completed", { item: { id: "cmd-1", type: "commandExecution", command: "npm test", exitCode: 1 } }) }] },
  { name: "legacy semantic command", frames: [{ line: semantic("item/started", { item: { id: "cmd-1", type: "commandExecution", command: "npm test" } }, "creator.harness_semantic_event.v1") }, { line: semantic("item.started", { item: { id: "cmd-2", type: "command_execution", command: "ignored legacy phase" } }) }] },
  { name: "Claude replay steer boundary", frames: [{ line: delta("Before") }, { line: json(delivered) }, { line: json(pickedUp) }, { line: delta("Same", "answer-1") }, { line: delta("After", "answer-2") }] },
  { name: "Claude fallback steer boundary", frames: [{ line: delta("Before") }, { line: json(delivered) }, { line: delta("After", "answer-2") }, { line: json({ ...pickedUp, evidence: { kind: "model_output_after_delivery", outputsAfterDelivery: 1 } }) }] },
  { name: "Codex legacy echo and duplicate echo", frames: [{ line: json({ ...delivered, source: "codex_cli" }) }, { line: semantic("item.started", { item: { type: "user_message", id: "echo-1", clientId: "steer-1" } }, "creator.harness_semantic_event.v1") }, { line: semantic("item/completed", { item: { type: "userMessage", id: "echo-1", clientId: "steer-1" } }) }, { line: delta("After") }] },
  { name: "steer text guards preserve precedence", frames: [{ line: semantic("item/started", { item: { type: "userMessage", id: "echo-1", clientId: "steer-1", text: "harness_steer_delivered" } }) }, { line: json({ ...pickedUp, extra: "harness_steer_delivered" }) }, { line: json({ ...pickedUp, source: "codex_cli", evidence: { kind: "model_output_after_delivery", outputsAfterDelivery: 1 } }) }] },
  { name: "whitespace unknown malformed primitive and empty lines", frames: ["  " + waiting + "\n", "{broken", "null", "[]", "7", '"text"', "{}", "", "  ", json({ format: "future.v2", payload: "userMessage" })].map(line => ({ line })) },
  { name: "evidence deltas stderr and lifecycle stay distinct", frames: [{ line: delta("evidence ignored"), kind: "evidence.added", marked: true }, { line: transport, kind: "evidence.added" }, { line: waiting, kind: "evidence.added", marked: true }, { line: transport, kind: "tool.stderr" }, { kind: "tool.started" }, { kind: "run.finished" }] },
  { name: "run changes clear activity", frames: [{ line: transport }, { line: delta("New", "answer-new"), runId: "run-2" }] },
  { name: "secondary surface without telemetry", telemetry: false, frames: [{ line: delta("Hello") }, { line: semantic("item/started", { item: { id: "cmd", type: "commandExecution", command: "npm test" } }) }] },
]

function eventFor(frame: Frame, seq: number): CodevalancheAgentEvent {
  const kind = frame.kind ?? "tool.stdout"
  return { v: 1, runId: frame.runId ?? "run-1", seq, ts: at, kind, payloadV: 1,
    payload: { capabilityId: "external_agent.run", ...(kind === "evidence.added"
      ? { kind: "stream_json", content: frame.line, ...(frame.marked ? { stdoutLine: true } : {}) }
      : { chunk: frame.line }) } } as CodevalancheAgentEvent
}

function runScenario(scenario: typeof scenarios[number], countParses = false) {
  const telemetry = scenario.telemetry === false ? null : createAgentChatHarnessTelemetry()
  let state = { runningElapsedMs: 321, runningStatusLabel: null } as unknown as StudioChatState
  const actions: StudioAction[] = []
  const returned: unknown[] = []
  const parses: number[] = []
  for (const [index, frame] of scenario.frames.entries()) {
    let count = 0
    const original = JSON.parse
    if (countParses) JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      count += 1
      return original(...args)
    }) as typeof JSON.parse
    try {
      returned.push(applyAgentChatDesktopProtocolStreamEvent({
        conversationKey: "conversation-1", assistantEntryId: `assistant:${scenario.name}`, event: eventFor(frame, index + 1), telemetry,
        getConversationChatState: () => state,
        dispatchChatActionForConversation: (_key, action) => {
          actions.push(action)
          if (action.type === "chat/setRunningProgress") state = { ...state, runningStatusLabel: action.label }
        },
      }))
    } finally { JSON.parse = original }
    parses.push(count)
  }
  return { output: { actions, returned, telemetry }, parses }
}

const fixture = new URL("../fixtures/astra118-chat-stream-characterization.json", import.meta.url)

test("Astra118 preserves the frozen live chat actions, text seams and telemetry", () => {
  const expected = JSON.parse(readFileSync(fixture, "utf8"))
  for (const scenario of scenarios) assert.deepEqual(runScenario(scenario).output, expected[scenario.name], scenario.name)
})

test("Astra118 decodes an output line at most once per live event", () => {
  for (const scenario of scenarios) {
    const { parses } = runScenario(scenario, true)
    for (const [index, count] of parses.entries()) {
      const frame = scenario.frames[index]!
      const isOutput = frame.kind === undefined || frame.kind === "tool.stdout" || (frame.kind === "evidence.added" && frame.marked)
      const expected = isOutput && frame.line?.trim() ? 1 : 0
      assert.equal(count, expected, `${scenario.name}, frame ${index + 1}: parsed ${count} times`)
    }
  }
})

test("Astra118 decoded facts obey the existing public readers", () => {
  for (const scenario of scenarios) for (const { line } of scenario.frames) {
    if (line === undefined) continue
    const output = decodeCodevalancheAgentChatOutputLine(line)
    assert.deepEqual(output.assistantDelta, parseCodevalancheAssistantDeltaLine(line))
    assert.deepEqual(output.transportError, readCodevalancheHarnessTransportError(line))
    assert.deepEqual(output.waiting, readCodevalancheHarnessWaiting(line))
    assert.deepEqual(output.backgroundWork, readCodevalancheHarnessBackgroundWork(line))
    assert.deepEqual(output.generationSpeed, readCodevalancheHarnessGenerationSpeed(line))
    assert.deepEqual(output.steerDelivered, readCodevalancheHarnessSteerDelivered(line))
    assert.deepEqual(output.steerPickedUp, readCodevalancheHarnessSteerPickedUp(line))
  }
})

test("Astra118 output scope and legacy schema coercions stay distinct", () => {
  const line = semantic("item/started", { item: { id: "cmd", type: "commandExecution", command: "npm test" } })
  const commandWithArraySchema = line.replace('"schema":"codevalanche.harness_semantic_event.v1"', '"schema":["codevalanche.harness_semantic_event.v1"]')
  assert.equal(decodeCodevalancheAgentChatOutputLine(commandWithArraySchema).command, null)
  const echo = json({ schema: ["creator.harness_semantic_event.v1"], harnessId: "codex", eventType: ["item.started"], raw: { item: { type: "userMessage", id: "echo", clientId: "steer" } } })
  assert.deepEqual(decodeCodevalancheAgentChatOutputLine(echo).steer, { kind: "echo", itemId: "echo", clientId: "steer" })
  assert.doesNotThrow(() => decodeCodevalancheAgentChatOutputLine(json({ schema: { toString: null } })))
  assert.equal(decodeCodevalancheAgentChatStreamEvent(eventFor({ line: delta("ignored"), kind: "evidence.added", marked: true }, 1))?.assistantDelta, null)
  assert.equal(decodeCodevalancheAgentChatStreamEvent(eventFor({ line: delta("ignored"), kind: "evidence.added" }, 1)), null)
  assert.equal(decodeCodevalancheAgentChatStreamEvent(eventFor({ kind: "run.finished" }, 1)), null)
})

test("Astra118 assistant deltas take precedence over unrelated malformed steer metadata", () => {
  for (const metadata of [{ schema: { toString: null } }, { schema: "creator.harness_semantic_event.v1", harnessId: "codex", eventType: { toString: null } }]) {
    const line = json({ format: "codevalanche.assistant_delta.v1", text: "userMessage", ...metadata })
    const actions: StudioAction[] = []
    const result = applyAgentChatDesktopProtocolStreamEvent({
      conversationKey: "conversation-1", assistantEntryId: "assistant:malformed-steer-metadata", event: eventFor({ line }, 1), telemetry: createAgentChatHarnessTelemetry(),
      getConversationChatState: () => ({ runningElapsedMs: 321 }) as StudioChatState,
      dispatchChatActionForConversation: (_key, action) => actions.push(action),
    })
    assert.deepEqual(result, { text: "userMessage", done: false, itemId: null })
    assert.deepEqual(actions, [
      { type: "chat/appendLocalEntryBody", entryId: "assistant:malformed-steer-metadata", text: "userMessage" },
      { type: "chat/setRunningProgress", elapsedMs: 321, label: "Receiving response..." },
    ])
    assert.throws(() => readAgentChatSteerSignal(line, "run-1"), TypeError, "direct legacy steer reader still evaluates the malformed metadata")
  }
})

test("Astra118 standalone telemetry ignores malformed steer metadata even on marked evidence", () => {
  const line = json({ schema: { toString: null }, text: "userMessage" })
  const telemetry = createAgentChatHarnessTelemetry()
  assert.equal(applyAgentChatHarnessTelemetryEvent(telemetry, eventFor({ line, kind: "evidence.added", marked: true }, 1)), false)
  assert.deepEqual(telemetry, createAgentChatHarnessTelemetry())
  for (const envelope of [waiting, transport]) {
    const line = json({ ...JSON.parse(envelope), text: "userMessage", schema: { toString: null } })
    const event = eventFor({ line }, 1)
    const telemetry = createAgentChatHarnessTelemetry()
    assert.equal(applyAgentChatHarnessTelemetryEvent(telemetry, event), true)
    if (envelope === waiting) assert.deepEqual(telemetry.waiting, readCodevalancheHarnessWaiting(envelope))
    else assert.equal(telemetry.transportError?.reason, "Wait")
    assert.throws(() => applyAgentChatDesktopProtocolStreamEvent({
      conversationKey: "conversation-1", assistantEntryId: "assistant:malformed-standalone-telemetry", event, telemetry: createAgentChatHarnessTelemetry(),
      getConversationChatState: () => ({}) as StudioChatState,
      dispatchChatActionForConversation: () => {},
    }), TypeError, "the full legacy handler did inspect steer metadata on non-deltas")
  }
})

for (const schema of ["codevalanche.harness_semantic_event.v1", "creator.harness_semantic_event.v1"]) {
  const line = semantic("item/commandExecution/outputDelta", [], schema)

  test(`Astra118 preserves the command label for array-valued command raw (${schema})`, () => {
    const { output, parses } = runScenario({ name: `array command raw:${schema}`, frames: [{ line }] }, true)
    assert.deepEqual(output.returned, [null])
    assert.deepEqual(output.actions, [{ type: "chat/setRunningProgress", elapsedMs: 321, label: "Command active" }])
    assert.equal(output.telemetry?.activityLabel, "Command active")
    assert.deepEqual(parses, [1])
  })

  test(`Astra118 clears a retry on array-valued command raw (${schema})`, () => {
    const retry = json({ format: "codevalanche.harness_transport_error.v1", source: "codex_cli", retryable: true, reason: "stream disconnected", attempt: 2 })
    const { output, parses } = runScenario({ name: `array command raw retry:${schema}`, frames: [{ line: retry }, { line }] }, true)
    assert.deepEqual(output.returned, [null, null])
    assert.deepEqual(output.actions, [
      { type: "chat/setRunningProgress", elapsedMs: 321, label: "The AI app (Claude/Codex) is retrying: stream disconnected" },
      { type: "chat/setRunningProgress", elapsedMs: 321, label: "Command active" },
    ])
    assert.equal(output.telemetry?.transportError, null)
    assert.equal(output.telemetry?.activityLabel, "Command active")
    assert.deepEqual(parses, [1, 1])
  })
}
