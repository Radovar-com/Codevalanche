/**
 * Mandate "ordinea mesajelor" (5 Dec 2026), §2 / T01, agent D: the ALFA
 * scenario through the app's real data path -- not the DOM.
 *
 *   request → ALFA → slow command running → "Verifică și PDF-ul" sent mid-run
 *   → the OLD command finishes after the intervention → the run reads it
 *   (Codex echo) → new step + BETA under it → finish → reload.
 *
 * Every line is built by the real producers (Codex semantic events, harness
 * steer envelopes), folded by the real reducers (steps fold, chat stream
 * handler, studio reducer, storage dedupe) and projected by the real
 * projection + activity slicer the transcript draws. The rows are compared
 * live, after finish and after a reload from the persisted rows, with the
 * number of times each word appears. Shapes: EXEMPLU-EVENIMENTE.md.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { projectCodevalancheStudioConversationTurns } = await import("../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts")
const { applyAgentChatDesktopProtocolStreamEvent, createAgentChatHarnessTelemetry } = await import("../../app/studio/_components/containers/agentChatRunEventHandlers.ts")
const { applyAgentChatHarnessTelemetryEvent } = await import("../../app/studio/_components/containers/agentChatRunEventHandlers.ts")
const { studioReducer } = await import("../../app/studio/_state/studioReducer.ts")
const { buildCodevalancheHarnessSteerDeliveredEnvelope, buildCodevalancheHarnessSteerPickedUpEnvelope } = await import("../../lib/agent/codevalancheAgentHarnessTelemetry.ts")
const { foldCodevalancheAgentRunSteps } = await import("../../lib/agent/codevalancheAgentRunSteps.ts")
const { projectCodevalancheHarnessSemanticEvent } = await import("../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts")
const { buildCodevalancheAgentTurnActivityTimeline, sliceCodevalancheAgentTurnActivityTimeline } = await import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts")
const { withCarriedConversationMessageAnnotations } = await import("../../lib/codevalanche/workspace/workspaceConversationMessageAnnotations.ts")
const { markCodevalancheTranscriptTurnsAnsweredBelow } = await import("../../app/studio/_components/transcript/transcriptTurnAnsweredBelow.ts")
const { presentCodevalancheStudioMidRunSteer } = await import("../../app/studio/_components/codevalancheStudioMidRunMessageModel.ts")

type StudioState = import("../../app/studio/_state/studioReducer.ts").StudioState
type StudioChatState = import("../../app/studio/_state/studioReducer.ts").StudioChatState
type StudioChatLocalEntry = import("../../app/studio/_state/studioReducer.ts").StudioChatLocalEntry
type AgentEvent = import("../../lib/agent/codevalancheAgentPlatformKernel.ts").CodevalancheAgentEvent
type Turn = ReturnType<typeof projectCodevalancheStudioConversationTurns>[number]
type Snapshot = ReturnType<typeof foldCodevalancheAgentRunSteps>

const RUN = "run_alfa"
const THREAD = "thread_alfa"
const CODEX_TURN = "turn_alfa_1"
const STEER_CLIENT_ID = "m_pdf"
const STEER_ID = `desktop-run-steer:${RUN}:${STEER_CLIENT_ID}`
const REQUEST = "Fă raportul"
const INTERVENTION = "Verifică și PDF-ul"
const BASE_MS = Date.parse("2026-12-05T10:00:00.000Z")

// ── the run's journal (steps + narration), as the Codex provider writes it ──

function createJournal() {
  let seq = 0
  const events: AgentEvent[] = []
  const push = (kind: AgentEvent["kind"], payload: unknown) => {
    seq += 1
    events.push({ v: 1, runId: RUN, seq, ts: new Date(BASE_MS + seq * 1000).toISOString(), kind, payloadV: 1, payload } as AgentEvent)
    return events[events.length - 1]!
  }
  const codex = (method: string, item: Record<string, unknown>) => {
    const line = JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: "codex", raw: { type: method, threadId: THREAD, turnId: CODEX_TURN, item } }))
    push("tool.stdout", { toolCallId: "tc_external", capabilityId: "external_agent.run", chunk: `${line}\n` })
    return push("evidence.added", { toolCallId: "tc_external", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json", content: line })
  }
  const stdout = (chunk: string) => push("tool.stdout", { toolCallId: "tc_external", capabilityId: "external_agent.run", chunk })
  return { events, push, codex, stdout }
}

const agentMessage = (id: string, text: string, phase: "commentary" | "final_answer" | null) =>
  ({ type: "agentMessage", id, text, phase, memoryCitation: null, delivery: null, questions: null })
const userMessage = (id: string, text: string, clientId: string | null) =>
  ({ type: "userMessage", id, clientId, content: [{ type: "text", text, text_elements: [] }] })
const command = (id: string, text: string, running: boolean) => ({
  type: "commandExecution", id, command: text, cwd: "C:\\proj", processId: null, source: "agent",
  status: running ? "inProgress" : "completed", commandActions: [], aggregatedOutput: "",
  exitCode: running ? null : 0, durationMs: running ? null : 9_000, pluginId: null, scriptPath: null,
})

const deliveredLine = `${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "codex_cli", runId: RUN, messageId: STEER_CLIENT_ID, turnId: CODEX_TURN })}\n`
const pickedUpLine = `${buildCodevalancheHarnessSteerPickedUpEnvelope({
  source: "codex_cli", runId: RUN, messageId: STEER_CLIENT_ID, deliveredTurnId: CODEX_TURN, turnId: CODEX_TURN, sameTurn: true,
  evidence: { kind: "native_user_message_replay" },
})}\n`

/** The scenario, cut at each moment it is read. */
function alfaJournal(until: "old_command_done" | "beta" | "finished") {
  const journal = createJournal()
  journal.push("run.started", { actor: { id: "local-user", kind: "local_user" }, workspace: { id: "w1", rootRef: "local:C:\\proj" } })
  journal.codex("item/completed", userMessage("item_prompt", REQUEST, null))
  journal.codex("item/started", agentMessage("msg_1", "", null))
  journal.codex("item/completed", agentMessage("msg_1", "ALFA", "commentary"))
  const slowStarted = journal.codex("item/started", command("cmd_slow", "npm run slow-report", true))
  // The person sends the intervention while the slow command runs; the harness takes the bytes.
  const sentAt = new Date(Date.parse(slowStarted.ts) + 500).toISOString()
  journal.stdout(deliveredLine)
  // The OLD command ends after the intervention: late activity of the old segment.
  journal.codex("item/completed", command("cmd_slow", "npm run slow-report", false))
  if (until !== "old_command_done") {
    journal.codex("item/completed", userMessage("item_steer", INTERVENTION, STEER_CLIENT_ID))
    journal.stdout(pickedUpLine)
    journal.codex("item/started", command("cmd_pdf", "pdfinfo raport.pdf", true))
    journal.codex("item/completed", command("cmd_pdf", "pdfinfo raport.pdf", false))
    journal.codex("item/completed", agentMessage("msg_2", "BETA", "final_answer"))
  }
  if (until === "finished") journal.push("run.finished", {})
  return { events: journal.events, sentAt }
}

// ── the chat's own copy: the stream handler and the studio reducer ──

function local(entry: Partial<StudioChatLocalEntry> & Pick<StudioChatLocalEntry, "id" | "role" | "body" | "createdAt">): StudioChatLocalEntry {
  return { title: entry.role === "user" ? "You" : "Codex", modelId: "codex:gpt-6-luna", ...entry } as StudioChatLocalEntry
}

const PROMPT = local({ id: "desktop-user-alfa", role: "user", body: REQUEST, createdAt: "2026-12-05T10:00:00.500Z", runId: RUN })
const LIVE_ID = "desktop-assistant-alfa"

function delta(text: string, itemId: string) {
  return JSON.stringify({ format: "codevalanche.assistant_delta.v1", source: "codex_app_server", itemId, text, done: false })
}
const codexEchoLine = JSON.stringify({
  schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex", eventType: "item/completed",
  raw: { type: "item/completed", item: { type: "userMessage", id: "item_steer", clientId: STEER_CLIENT_ID, content: [{ type: "text", text: INTERVENTION }] } },
})
const commandDoneLine = JSON.stringify(projectCodevalancheHarnessSemanticEvent({
  harnessId: "codex", raw: { type: "item/completed", threadId: THREAD, turnId: CODEX_TURN, item: command("cmd_slow", "npm run slow-report", false) },
}))

function liveChat() {
  const telemetry = createAgentChatHarnessTelemetry()
  let state = {
    chat: {
      runningElapsedMs: 0, runningStatusLabel: "",
      localEntries: [PROMPT, // Bound to the run at admission (`bindAgentChatLifecycleAssistantRun`).
      local({ id: LIVE_ID, role: "assistant", body: "", createdAt: "2026-12-05T10:00:01.000Z", runId: RUN, status: "responding" })],
    },
  } as unknown as StudioState
  let seq = 0
  const deliver = (chunk: string) => {
    applyAgentChatDesktopProtocolStreamEvent({
      conversationKey: "conv_alfa", assistantEntryId: LIVE_ID, telemetry,
      event: { v: 1, runId: RUN, seq: ++seq, ts: "2026-12-05T10:00:00.000Z", kind: "tool.stdout", payloadV: 1, payload: { capabilityId: "external_agent.run", chunk } } as AgentEvent,
      getConversationChatState: () => state.chat as StudioChatState,
      dispatchChatActionForConversation: (_key: string, action: Parameters<typeof studioReducer>[1]) => { state = studioReducer(state, action) },
    })
  }
  return {
    deliver,
    dispatch: (action: Parameters<typeof studioReducer>[1]) => { state = studioReducer(state, action) },
    entries: () => (state.chat as StudioChatState).localEntries,
    entry: () => (state.chat as StudioChatState).localEntries.find((entry) => entry.id === LIVE_ID)!,
    receipt: () => telemetry.steers.find((steer) => steer.messageId === STEER_CLIENT_ID) ?? null,
  }
}

// ── what the transcript draws: each turn, and each piece's own stretch of steps ──

function rows(turns: readonly Turn[], snapshot: Snapshot): string[] {
  const drawn: string[] = []
  for (const turn of turns) {
    if (turn.role === "user") {
      drawn.push(`user:${turn.body}`)
      continue
    }
    const segment = turn.steerSegment
    const body = segment ? segment.answerBody : turn.body
    const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot, body })
    const items = segment && segment.start !== undefined && segment.end !== undefined
      ? sliceCodevalancheAgentTurnActivityTimeline(timeline, { start: segment.start, end: segment.end, afterSteer: segment.afterSteer ?? null, beforeSteer: segment.beforeSteer ?? null }).items
      : timeline.items
    const parts = items.map((item) => item.type === "text" ? `text:${item.text.trim()}`
      : item.type === "group" ? `${item.family}:${item.steps.map((step) => `${step.id}=${step.status}`).join("+")}`
        : `${item.narration.kind}:${item.narration.text}`)
    drawn.push(`assistant[${parts.join(" | ")}]`)
  }
  return drawn
}

/** How many times `word` is on screen: in the drawn pieces and step rows. */
const occurrences = (drawn: readonly string[], word: string) => drawn.join("\n").split(word).length - 1

function serverRows(answer: { body: string; steerSegments?: unknown; steerSegmentLead?: string }) {
  return [
    { id: `message:desktop-run-user:${RUN}`, kind: "user" as const, title: "Prompt", body: REQUEST, createdAt: "2026-12-05T10:00:00.500Z", relatedId: RUN, status: "neutral" as const },
    { id: `message:${STEER_ID}`, kind: "user" as const, title: "Prompt", body: INTERVENTION, createdAt: "2026-12-05T10:00:10.500Z", relatedId: null, status: "neutral" as const },
    { id: `message:desktop-run-assistant:${RUN}`, kind: "agent" as const, title: "Codex", createdAt: "2026-12-05T10:00:40.000Z", relatedId: RUN, status: "success" as const, ...answer },
  ]
}

test("T01 ALFA: live, after finish and after reload -- same rows, same steps in the same place, each word once", () => {
  const chat = liveChat()
  chat.deliver(delta("ALFA", "msg_1"))
  chat.deliver(deliveredLine)
  const early = alfaJournal("old_command_done")
  const steer = local({ id: STEER_ID, role: "user", body: INTERVENTION, createdAt: early.sentAt, runId: null })
  chat.dispatch({ type: "chat/addLocalEntries", entries: [steer] })
  chat.dispatch({ type: "chat/addLocalEntries", entries: [{ ...chat.entry(), status: "running_tool" }] })

  // ① The old command finished AFTER the intervention: same row, above it. Not a reading.
  chat.deliver(`${commandDoneLine}\n`)
  assert.equal(chat.receipt()?.state, "steering", "late activity of the old segment does not confirm the intervention")
  const snapshotEarly = foldCodevalancheAgentRunSteps(early.events)
  let turns = projectCodevalancheStudioConversationTurns({ serverEntries: [], localEntries: chat.entries() })
  assert.deepEqual(rows(turns, snapshotEarly), [
    `user:${REQUEST}`,
    "assistant[text:ALFA | command:codex:cmd_slow=done]",
    `user:${INTERVENTION}`,
    "assistant[]",
  ])
  let answered = markCodevalancheTranscriptTurnsAnsweredBelow(turns)
  const steerRow = turns.findIndex((turn) => turn.id === STEER_ID)
  assert.equal(presentCodevalancheStudioMidRunSteer({ state: "steering" }, answered[steerRow]).line, "", "no invented reading")

  // ② The run reads it (Codex echoes the message with the Studio's id).
  chat.deliver(`${codexEchoLine}\n`)
  chat.deliver(pickedUpLine)
  assert.equal(chat.receipt()?.state, "picked_up")
  turns = projectCodevalancheStudioConversationTurns({ serverEntries: [], localEntries: chat.entries() })
  answered = markCodevalancheTranscriptTurnsAnsweredBelow(turns)
  assert.notEqual(presentCodevalancheStudioMidRunSteer({ state: "picked_up" }, answered[steerRow]).line, "",
    "read and not answered yet: the passing 'Read by the agent' line shows (the empty open stretch under it is no answer)")

  // ③ New step + BETA, under the intervention.
  chat.deliver(delta("BETA", "msg_2"))
  const beta = alfaJournal("beta")
  turns = projectCodevalancheStudioConversationTurns({ serverEntries: [], localEntries: chat.entries() })
  const live = rows(turns, foldCodevalancheAgentRunSteps(beta.events))
  assert.deepEqual(live, [
    `user:${REQUEST}`,
    "assistant[text:ALFA | command:codex:cmd_slow=done]",
    `user:${INTERVENTION}`,
    "assistant[command:codex:cmd_pdf=done | text:BETA]",
  ])
  answered = markCodevalancheTranscriptTurnsAnsweredBelow(turns)
  assert.equal(presentCodevalancheStudioMidRunSteer({ state: "picked_up" }, answered[steerRow]).line, "", "answered: 'Read by the agent' does not stay")

  // ④ The run ends: Codex keeps its last item as the answer; the reducer keeps the cut.
  chat.dispatch({ type: "chat/addLocalEntries", entries: [local({ id: LIVE_ID, role: "assistant", body: "BETA", createdAt: "2026-12-05T10:00:40.000Z", runId: RUN, status: "done" })] })
  const finishedLocal = chat.entry()
  assert.equal(finishedLocal.steerSegmentLead, "ALFA\n\n")
  // The server's row wins the storage dedupe and carries the cut (#75).
  const persisted = withCarriedConversationMessageAnnotations({ body: "BETA" } as { body: string; steerSegments?: never[]; steerSegmentLead?: string }, finishedLocal, { final: true })
  const server = serverRows(persisted)
  const settled = foldCodevalancheAgentRunSteps(alfaJournal("finished").events)
  const expected = [
    `user:${REQUEST}`,
    "assistant[text:ALFA | command:codex:cmd_slow=done]",
    `user:${INTERVENTION}`,
    "assistant[command:codex:cmd_pdf=done | text:BETA]",
  ]
  const finished = rows(projectCodevalancheStudioConversationTurns({ serverEntries: server, localEntries: chat.entries() }), settled)
  assert.deepEqual(finished, expected, "after finish")

  // ⑤ Reload: only the persisted rows and the persisted steps snapshot.
  const reloaded = rows(projectCodevalancheStudioConversationTurns({ serverEntries: server, localEntries: [] }), settled)
  assert.deepEqual(reloaded, expected, "after reload")

  for (const [moment, drawn] of [["live", live], ["finished", finished], ["reloaded", reloaded]] as const) {
    assert.equal(occurrences(drawn, "ALFA"), 1, `${moment}: ALFA once`)
    assert.equal(occurrences(drawn, "BETA"), 1, `${moment}: BETA once`)
    assert.equal(occurrences(drawn, INTERVENTION), 1, `${moment}: the intervention once`)
    assert.equal(occurrences(drawn, "cmd_slow"), 1, `${moment}: the old command is one row`)
    assert.ok(!drawn.some((row) => /ALFA[\s\S]*BETA/u.test(row)), `${moment}: no final "ALFA BETA" copy`)
  }
})

test("T01 counter-example: live and saved already share identity -- one copy of each message", () => {
  const settled = foldCodevalancheAgentRunSteps(alfaJournal("finished").events)
  const marks = [{ steerMessageId: STEER_ID, at: "ALFA\n\n".length }]
  const server = serverRows({ body: "BETA", steerSegments: marks, steerSegmentLead: "ALFA\n\n" })
  // The chat's copies already carry the saved ids (same message, same identity).
  const localEntries = [
    local({ id: `desktop-run-user:${RUN}`, role: "user", body: REQUEST, createdAt: "2026-12-05T10:00:00.500Z", runId: RUN }),
    local({ id: STEER_ID, role: "user", body: INTERVENTION, createdAt: "2026-12-05T10:00:10.500Z", runId: null }),
    local({ id: `desktop-run-assistant:${RUN}`, role: "assistant", body: "BETA", createdAt: "2026-12-05T10:00:40.000Z", runId: RUN, status: "done", steerSegments: marks, steerSegmentLead: "ALFA\n\n" }),
  ]
  const turns = projectCodevalancheStudioConversationTurns({ serverEntries: server, localEntries })
  assert.equal(turns.length, 4)
  assert.deepEqual(rows(turns, settled), [
    `user:${REQUEST}`,
    "assistant[text:ALFA | command:codex:cmd_slow=done]",
    `user:${INTERVENTION}`,
    "assistant[command:codex:cmd_pdf=done | text:BETA]",
  ])
})

void applyAgentChatHarnessTelemetryEvent
