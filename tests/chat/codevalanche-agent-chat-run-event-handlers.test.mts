import assert from "node:assert/strict"
import test from "node:test"

import { applyAgentChatDesktopProtocolStreamEvent } from "../../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import type { StudioAction, StudioChatState } from "../../app/studio/_state/studioReducer.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

test("desktop protocol stdout appends the exact assistant delta and updates progress", () => {
  const actions: StudioAction[] = []
  const event = {
    v: 1,
    runId: "run-1",
    seq: 1,
    ts: "2026-08-29T12:00:00.000Z",
    kind: "tool.stdout",
    payloadV: 1,
    payload: {
      chunk: JSON.stringify({
        format: "codevalanche.assistant_delta.v1",
        text: "exact delta",
        done: false,
      }),
    },
  } as CodevalancheAgentEvent

  const result = applyAgentChatDesktopProtocolStreamEvent({
    conversationKey: "conversation-1",
    assistantEntryId: "assistant-1",
    event,
    getConversationChatState: () => ({ runningElapsedMs: 321 }) as StudioChatState,
    dispatchChatActionForConversation: (_conversationKey, action) => actions.push(action),
  })

  assert.deepEqual(result, { text: "exact delta", done: false, itemId: null })
  assert.deepEqual(actions, [
    { type: "chat/appendLocalEntryBody", entryId: "assistant-1", text: "exact delta" },
    { type: "chat/setRunningProgress", elapsedMs: 321, label: "Receiving response..." },
  ])
})

test("the conversation stream presents a native event before publishing its steps, with independent conversation telemetry", async () => {
  const { createAgentChatDesktopProtocolStreamPresentation, createAgentChatHarnessTelemetry } =
    await import("../../app/studio/_components/containers/agentChatRunEventHandlers.ts")
  type Steps = Parameters<Parameters<typeof createAgentChatDesktopProtocolStreamPresentation>[0]["acceptRunSteps"]>[0]
  const published: Steps[] = []
  const order: string[] = []
  const steerChanges: string[] = []
  const telemetry = new Map<string, ReturnType<typeof createAgentChatHarnessTelemetry>>()
  const present = createAgentChatDesktopProtocolStreamPresentation({
    workspace: { id: "local", rootDir: " C:/fixture " },
    harnessTelemetryByConversationRef: { current: telemetry },
    getConversationChatState: () => ({ runningElapsedMs: 321 }) as StudioChatState,
    observeAttachmentHistoryEvent: () => { order.push("attachments"); return undefined },
    dispatchChatActionForConversation: (conversationKey, action) => { order.push(`${conversationKey}:${action.type}`) },
    onSteerReceiptsChanged: conversationKey => { order.push("receipts"); steerChanges.push(conversationKey) },
    acceptRunSteps: input => { order.push("steps"); published.push(input) },
  })
  const local = "local:conversation"
  const foreign = "foreign:conversation"
  const stdout = (runId: string, seq: number, chunk: object): CodevalancheAgentEvent => ({
    v: 1, runId, seq, ts: "2026-09-08T13:00:00.000Z", kind: "tool.stdout", payloadV: 1,
    payload: { capabilityId: "external_agent.run", providerId: "external-agent", toolCallId: "test-tool", chunk: JSON.stringify(chunk) },
  })
  const delivered = stdout("run-1", 1, {
    format: "codevalanche.harness_steer_delivered.v1", source: "claude_cli",
    runId: "run-1", messageId: "message-1", turnId: "turn-1", deliveredAt: "2026-09-08T13:00:00.000Z",
  })
  present(local, "assistant-1", delivered)
  const firstTelemetry = telemetry.get(local)
  assert.ok(firstTelemetry)
  const firstReceipts = firstTelemetry.steers.slice()
  assert.equal(firstReceipts[0]?.state, "steering")
  assert.deepEqual(order.slice(-2), ["receipts", "steps"])

  order.length = 0
  const delta = stdout("run-1", 2, { format: "codevalanche.assistant_delta.v1", text: "Exact delta", done: false })
  assert.deepEqual(present(local, "assistant-1", delta), { text: "Exact delta", done: false, itemId: null })
  assert.deepEqual(order, ["attachments", `${local}:chat/appendLocalEntryBody`, `${local}:chat/setRunningProgress`, "steps"])
  assert.equal(telemetry.get(local), firstTelemetry)
  assert.deepEqual(telemetry.get(local)?.steers, firstReceipts, "an unrelated frame preserves native steer receipts")
  present(foreign, "assistant-2", stdout("run-2", 1, { format: "codevalanche.assistant_delta.v1", text: "Other", done: false }))
  assert.notEqual(telemetry.get(foreign), firstTelemetry)
  assert.deepEqual(telemetry.get(foreign)?.steers, [])
  assert.deepEqual(steerChanges, [local], "only the delivered steer changes the receipt view")

  assert.deepEqual(published.map(({ conversationKey, workspaceId, workspaceRoot }) => [conversationKey, workspaceId, workspaceRoot]), [
    [local, "local", "C:/fixture"], [local, "local", "C:/fixture"], [foreign, null, null],
  ])
  assert.ok(published.every(({ stateSource }) => stateSource === "engine"))
  const normalized = published[1].event
  assert.ok("recordedEvent" in normalized)
  assert.equal(normalized.recordedEvent, delta)
})

test("native command output is visible and repeated stdout does not redraw unchanged progress", async () => {
  const { createAgentChatHarnessTelemetry } = await import("../../app/studio/_components/containers/agentChatRunEventHandlers.ts")
  const telemetry = createAgentChatHarnessTelemetry()
  const actions: StudioAction[] = []
  let state = { runningElapsedMs: 321, runningStatusLabel: null } as unknown as StudioChatState
  const deliver = (chunk: string, seq: number) => applyAgentChatDesktopProtocolStreamEvent({
    conversationKey: "conversation-1", assistantEntryId: "assistant-1", telemetry,
    event: { v: 1, runId: "run-1", seq, ts: "2026-09-08T13:00:00.000Z", kind: "tool.stdout", payloadV: 1,
      payload: { capabilityId: "external_agent.run", chunk } } as CodevalancheAgentEvent,
    getConversationChatState: () => state,
    dispatchChatActionForConversation: (_key, action) => {
      actions.push(action)
      if (action.type === "chat/setRunningProgress") state = { ...state, runningStatusLabel: action.label } as StudioChatState
    },
  })
  const chunk = JSON.stringify({ schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex",
    eventType: "item/commandExecution/outputDelta", raw: { type: "item/commandExecution/outputDelta", itemId: "exec-1", delta: "  provinceSection: ProvinceSection;" },
    presentation: { kind: "generic", component: "generic_event", label: "New codex event: item/commandExecution/outputDelta" }, links: [] })
  deliver(chunk, 1)
  assert.equal((actions[0] as { label?: string }).label, "Command active")
  for (let seq = 2; seq <= 5808; seq++) deliver(chunk, seq)
  deliver(JSON.stringify({ format: "unrelated_telemetry" }), 5809)
  assert.equal(actions.length, 1, "unchanged native output and unrelated telemetry preserve activity without dispatch storms")
})


test("mock SSE command lifecycle remains visible through 5808 output/evidence events before completion", async () => {
  const { createAgentChatHarnessTelemetry } = await import("../../app/studio/_components/containers/agentChatRunEventHandlers.ts")
  const { runCodevalancheAgentNextActionsStreamed } = await import("../../lib/agent/codevalancheAgentProtocolClient.ts")
  const { createEmptyCodevalancheChatKernelState: createEmptyCodevalancheAgentRunState } = await import("../../lib/agent/codevalancheAgentRunStateHelpers.ts")
  const telemetry = createAgentChatHarnessTelemetry()
  let state = { runningElapsedMs: 480_000, runningStatusLabel: "Running desktop agent..." } as StudioChatState
  const labels: string[] = []
  const encoder = new TextEncoder()
  let seq = 0
  const makeEvent = (kind: string, payload: unknown) => ({ v: 1, runId: "run-1", seq: ++seq,
    ts: "2026-09-08T13:00:00.000Z", kind, payloadV: 1, payload })
  const semantic = (eventType: string, raw: unknown) => JSON.stringify({ schema: "codevalanche.harness_semantic_event.v1",
    harnessId: "codex", eventType, raw, presentation: { kind: "generic" }, links: [] })
  const frame = (event: unknown) => encoder.encode(`event: agent_event\ndata: ${JSON.stringify(event)}\n\n`)
  let delivered = 0
  const result = await runCodevalancheAgentNextActionsStreamed("run-1", {
    fetchImpl: async () => ({ ok: true, body: new ReadableStream({ start(controller) {
      const started = semantic("item/started", { item: { id: "exec-1", type: "commandExecution", command: "Get-Content src/page.tsx", status: "inProgress" } })
      controller.enqueue(frame(makeEvent("tool.stdout", { capabilityId: "external_agent.run", chunk: started })))
      for (let i = 0; i < 2904; i++) {
        const chunk = semantic("item/commandExecution/outputDelta", { itemId: "exec-1", delta: "\\r\\n" })
        controller.enqueue(frame(makeEvent("tool.stdout", { capabilityId: "external_agent.run", chunk })))
        controller.enqueue(frame(makeEvent("evidence.added", { kind: "stream_json", content: chunk })))
      }
      const finished = semantic("item/completed", { item: { id: "exec-1", type: "commandExecution", command: "Get-Content src/page.tsx", status: "completed", exitCode: 0 } })
      controller.enqueue(frame(makeEvent("tool.stdout", { capabilityId: "external_agent.run", chunk: finished })))
      controller.enqueue(encoder.encode(`event: final_response\ndata: ${JSON.stringify({ requestId: "run", ok: true, runId: "run-1", state: { ...createEmptyCodevalancheAgentRunState(), runId: "run-1", status: "finished" } })}\n\n`))
      controller.close()
    } }) }),
    onEvent(event) {
      delivered++
      applyAgentChatDesktopProtocolStreamEvent({ conversationKey: "conversation-1", assistantEntryId: "assistant-1", telemetry, event,
        getConversationChatState: () => state,
        dispatchChatActionForConversation: (_key, action) => {
          if (action.type === "chat/setRunningProgress" && action.label) {
            labels.push(action.label)
            state = { ...state, runningStatusLabel: action.label }
          }
        },
      })
      if (delivered === 5809) assert.equal(state.runningStatusLabel, "Running Get-Content src/page.tsx")
    },
  })
  assert.equal(result.ok, true)
  assert.equal(delivered, 5810)
  assert.deepEqual(labels, ["Running Get-Content src/page.tsx", "Done: Get-Content src/page.tsx"])
})

test("a transport error from the previous run never prefixes the next run's labels (D1)", async () => {
  const { createAgentChatHarnessTelemetry } = await import("../../app/studio/_components/containers/agentChatRunEventHandlers.ts")
  const { buildCodevalancheHarnessTransportErrorEnvelope } = await import("../../lib/agent/codevalancheAgentHarnessTelemetry.ts")
  const telemetry = createAgentChatHarnessTelemetry()
  const labels: string[] = []
  const chatState = { runningElapsedMs: 0, runningStatusLabel: null } as unknown as StudioChatState
  const apply = (runId: string, chunk: string) => applyAgentChatDesktopProtocolStreamEvent({
    conversationKey: "conversation-1",
    assistantEntryId: `assistant-${runId}`,
    event: {
      v: 1,
      runId,
      seq: 1,
      ts: "2026-09-08T12:00:00.000Z",
      kind: "tool.stdout",
      payloadV: 1,
      payload: { capabilityId: "external_agent.run", chunk },
    } as CodevalancheAgentEvent,
    telemetry,
    getConversationChatState: () => chatState,
    dispatchChatActionForConversation: (_conversationKey, action) => {
      if (action.type === "chat/setRunningProgress") labels.push(action.label)
    },
  })

  // Run 1: the harness refuses with a typed, terminal error.
  apply("run-1", buildCodevalancheHarnessTransportErrorEnvelope({
    source: "codex_cli",
    retryable: false,
    attempt: 1,
    status: 402,
    code: "codex_cli_api_credits_exhausted",
    reason: "Codex API credits exhausted",
  }))
  assert.match(labels.at(-1) ?? "", /^The AI app \(Claude\/Codex\) reported an error: codex_cli_api_credits_exhausted/)

  // Run 2: a different model, working normally. Its first frame must not wear
  // run 1's error -- which it did on 0.2.7040 until a generation-speed frame
  // happened to clear it.
  apply("run-2", "plain harness output")
  assert.equal(labels.at(-1), "Running desktop agent...")
  assert.equal(telemetry.transportError, null)
  assert.equal(telemetry.generationSpeed, null)
  assert.equal(telemetry.activityRunId, "run-2")
})

test("a command Codex's reviewer declined never reads as Done in the live status line", () => {
  // Installed 0.2.8756 (4 Oct 2026): with "Approve for me" on a local model every command came back
  // as item/completed with status "declined" and no exit code, and the live line said "Done: <command>".
  const labels: string[] = []
  const finished = JSON.stringify({ schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex", eventType: "item/completed",
    raw: { item: { id: "exec-9", type: "commandExecution", command: "Get-ChildItem -Recurse -Filter todo-core.mjs", status: "declined", exitCode: null } },
    presentation: { kind: "generic" }, links: [] })
  applyAgentChatDesktopProtocolStreamEvent({
    conversationKey: "conversation-1",
    assistantEntryId: "assistant-1",
    event: { v: 1, runId: "run-9", seq: 1, ts: "2026-10-04T20:47:20.000Z", kind: "tool.stdout", payloadV: 1,
      payload: { capabilityId: "external_agent.run", chunk: finished } } as CodevalancheAgentEvent,
    getConversationChatState: () => ({ runningElapsedMs: 1_000 }) as StudioChatState,
    dispatchChatActionForConversation: (_key, action) => {
      if (action.type === "chat/setRunningProgress" && action.label) labels.push(action.label)
    },
  })
  assert.equal(labels.length, 1)
  assert.match(labels[0]!, /^Denied: Get-ChildItem -Recurse -Filter todo-core\.mjs$/u)
})
