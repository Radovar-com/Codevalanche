/**
 * Mandate "ordinea mesajelor" (5 Dec 2026), T02 / T03, agent D: the limits of
 * the ALFA chronology, through the same real path as
 * `d-alfa-chronology-projection.test.mts` (stream handler → studio reducer →
 * conversation projection). No loss, no duplicate, no invented reading.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { projectCodevalancheStudioConversationTurns } = await import("../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts")
const { applyAgentChatDesktopProtocolStreamEvent, createAgentChatHarnessTelemetry } = await import("../../app/studio/_components/containers/agentChatRunEventHandlers.ts")
const { studioReducer } = await import("../../app/studio/_state/studioReducer.ts")
const { buildCodevalancheHarnessSteerDeliveredEnvelope, buildCodevalancheHarnessSteerPickedUpEnvelope } = await import("../../lib/agent/codevalancheAgentHarnessTelemetry.ts")

type StudioState = import("../../app/studio/_state/studioReducer.ts").StudioState
type StudioChatState = import("../../app/studio/_state/studioReducer.ts").StudioChatState
type StudioChatLocalEntry = import("../../app/studio/_state/studioReducer.ts").StudioChatLocalEntry
type AgentEvent = import("../../lib/agent/codevalancheAgentPlatformKernel.ts").CodevalancheAgentEvent

const RUN = "run_alfa"
const OLD_RUN = "run_before"
const steerId = (clientId: string, run = RUN) => `desktop-run-steer:${run}:${clientId}`
const LIVE_ID = "desktop-assistant-alfa"

function local(entry: Partial<StudioChatLocalEntry> & Pick<StudioChatLocalEntry, "id" | "role" | "body" | "createdAt">): StudioChatLocalEntry {
  return { title: entry.role === "user" ? "You" : "Codex", modelId: "codex:gpt-6-luna", ...entry } as StudioChatLocalEntry
}
const PROMPT = local({ id: "desktop-user-alfa", role: "user", body: "Fă raportul", createdAt: "2026-12-05T10:00:00.500Z", runId: RUN })
const steer = (clientId: string, body: string, createdAt: string) => local({ id: steerId(clientId), role: "user", body, createdAt, runId: null })

const delta = (text: string, itemId: string) => JSON.stringify({ format: "codevalanche.assistant_delta.v1", source: "codex_app_server", itemId, text, done: false })
const delivered = (clientId: string, run = RUN) => buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "codex_cli", runId: run, messageId: clientId, turnId: "turn_1" })
const pickedUp = (clientId: string, run = RUN) => buildCodevalancheHarnessSteerPickedUpEnvelope({
  source: "codex_cli", runId: run, messageId: clientId, deliveredTurnId: "turn_1", turnId: "turn_1", sameTurn: true, evidence: { kind: "native_user_message_replay" },
})
const echo = (clientId: string | null, itemId: string, text = "Verifică și PDF-ul") => JSON.stringify({
  schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex", eventType: "item/completed",
  raw: { type: "item/completed", item: { type: "userMessage", id: itemId, ...(clientId ? { clientId } : {}), content: [{ type: "text", text }] } },
})

function liveChat(extra: StudioChatLocalEntry[] = []) {
  const telemetry = createAgentChatHarnessTelemetry()
  let state = {
    chat: {
      runningElapsedMs: 0, runningStatusLabel: "",
      localEntries: [...extra, PROMPT, local({ id: LIVE_ID, role: "assistant", body: "", createdAt: "2026-12-05T10:00:01.000Z", runId: RUN, status: "responding" })],
    },
  } as unknown as StudioState
  let seq = 0
  return {
    deliver(chunk: string, at = ++seq) {
      applyAgentChatDesktopProtocolStreamEvent({
        conversationKey: "conv_alfa", assistantEntryId: LIVE_ID, telemetry,
        event: { v: 1, runId: RUN, seq: at, ts: "2026-12-05T10:00:00.000Z", kind: "tool.stdout", payloadV: 1, payload: { capabilityId: "external_agent.run", chunk: `${chunk}\n` } } as AgentEvent,
        getConversationChatState: () => state.chat as StudioChatState,
        dispatchChatActionForConversation: (_key: string, action: Parameters<typeof studioReducer>[1]) => { state = studioReducer(state, action) },
      })
    },
    add(...entries: StudioChatLocalEntry[]) { state = studioReducer(state, { type: "chat/addLocalEntries", entries }) },
    entries: () => (state.chat as StudioChatState).localEntries,
    entry: () => (state.chat as StudioChatState).localEntries.find((entry) => entry.id === LIVE_ID)!,
    receipts: () => telemetry.steers,
  }
}

const bodies = (localEntries: readonly StudioChatLocalEntry[], serverEntries: Parameters<typeof projectCodevalancheStudioConversationTurns>[0]["serverEntries"] = []) =>
  projectCodevalancheStudioConversationTurns({ serverEntries, localEntries }).map((turn) => `${turn.role}:${turn.body}`)

test("T02: an intervention read before the first character puts the whole answer under it", () => {
  const chat = liveChat()
  chat.add(steer("m1", "Verifică și PDF-ul", "2026-12-05T10:00:02.000Z"))
  chat.deliver(delivered("m1"))
  chat.deliver(echo("m1", "item_user_2"))
  chat.deliver(delta("BETA", "msg_1"))
  assert.deepEqual(bodies(chat.entries()), ["user:Fă raportul", "user:Verifică și PDF-ul", "assistant:BETA"])
})

test("T02: two consecutive interventions with no answer between them -- both above the words written after them, in the order sent", () => {
  const chat = liveChat()
  chat.deliver(delta("ALFA", "msg_1"))
  chat.add(steer("m1", "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z"), steer("m2", "Și tabelul", "2026-12-05T10:00:11.000Z"))
  chat.deliver(delivered("m1"))
  chat.deliver(delivered("m2"))
  chat.deliver(echo("m1", "item_user_2"))
  chat.deliver(echo("m2", "item_user_3"))
  chat.deliver(delta("BETA", "msg_2"))
  assert.deepEqual(bodies(chat.entries()), ["user:Fă raportul", "assistant:ALFA", "user:Verifică și PDF-ul", "user:Și tabelul", "assistant:BETA"])
})

test("T02: two interventions with work between them -- each answer piece under its own message", () => {
  const chat = liveChat()
  chat.deliver(delta("ALFA", "msg_1"))
  chat.add(steer("m1", "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z"))
  chat.deliver(delivered("m1"))
  chat.deliver(echo("m1", "item_user_2"))
  chat.deliver(delta("BETA", "msg_2"))
  chat.add(steer("m2", "Și tabelul", "2026-12-05T10:00:20.000Z"))
  chat.deliver(delivered("m2"))
  chat.deliver(echo("m2", "item_user_3"))
  chat.deliver(delta("GAMA", "msg_3"))
  assert.deepEqual(bodies(chat.entries()), ["user:Fă raportul", "assistant:ALFA", "user:Verifică și PDF-ul", "assistant:BETA", "user:Și tabelul", "assistant:GAMA"])
})

test("T02: two interventions with identical words are two messages", () => {
  const chat = liveChat()
  chat.deliver(delta("ALFA", "msg_1"))
  chat.add(steer("m1", "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z"), steer("m2", "Verifică și PDF-ul", "2026-12-05T10:00:11.000Z"))
  chat.deliver(delivered("m1"))
  chat.deliver(delivered("m2"))
  chat.deliver(echo("m1", "item_user_2"))
  chat.deliver(echo("m2", "item_user_3"))
  chat.deliver(delta("BETA", "msg_2"))
  const shown = bodies(chat.entries())
  assert.equal(shown.filter((row) => row === "user:Verifică și PDF-ul").length, 2)
  assert.deepEqual(shown, ["user:Fă raportul", "assistant:ALFA", "user:Verifică și PDF-ul", "user:Verifică și PDF-ul", "assistant:BETA"])
  // Saved, the two keep their own ids: still two.
  const server = [
    { id: `message:${steerId("m1")}`, kind: "user" as const, title: "Prompt", body: "Verifică și PDF-ul", createdAt: "2026-12-05T10:00:10.000Z", relatedId: null, status: "neutral" as const },
    { id: `message:${steerId("m2")}`, kind: "user" as const, title: "Prompt", body: "Verifică și PDF-ul", createdAt: "2026-12-05T10:00:11.000Z", relatedId: null, status: "neutral" as const },
  ]
  assert.equal(bodies(chat.entries(), server).filter((row) => row === "user:Verifică și PDF-ul").length, 2)
})

test("T03: a duplicated event (same delivery, echo, pickup and delta replayed) marks once and writes once", () => {
  const chat = liveChat()
  chat.deliver(delta("ALFA", "msg_1"), 1)
  chat.add(steer("m1", "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z"))
  chat.deliver(delivered("m1"), 2)
  chat.deliver(delivered("m1"), 2)
  chat.deliver(echo("m1", "item_user_2"), 3)
  chat.deliver(echo("m1", "item_user_2"), 3)
  chat.deliver(pickedUp("m1"), 4)
  chat.deliver(pickedUp("m1"), 4)
  chat.deliver(delta("BETA", "msg_2"), 5)
  chat.deliver(delta("BETA", "msg_2"), 5)
  assert.equal(chat.entry().steerSegments?.length, 1)
  assert.equal(chat.receipts().length, 1)
  assert.deepEqual(bodies(chat.entries()), ["user:Fă raportul", "assistant:ALFA", "user:Verifică și PDF-ul", "assistant:BETA"])
})

test("T03: a gap in the sequence (the delivery record lost) -- the reading alone still places the message; nothing invented", () => {
  const chat = liveChat()
  chat.deliver(delta("ALFA", "msg_1"), 1)
  chat.add(steer("m1", "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z"))
  // seq 2 (the delivery) never arrives.
  chat.deliver(echo("m1", "item_user_2"), 3)
  chat.deliver(delta("BETA", "msg_2"), 4)
  assert.deepEqual(bodies(chat.entries()), ["user:Fă raportul", "assistant:ALFA", "user:Verifică și PDF-ul", "assistant:BETA"])
  // Without any reading (delivery only), nothing is cut and nothing confirmed.
  const unread = liveChat()
  unread.deliver(delta("ALFA", "msg_1"))
  unread.add(steer("m1", "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z"))
  unread.deliver(delivered("m1"))
  unread.deliver(delta(" și încă ceva", "msg_1"))
  assert.equal(unread.entry().steerSegments, undefined)
  assert.equal(unread.receipts()[0]?.state, "steering")
})

test("T03: echo and save in reverse order -- the saved row first, the chat's copy after: one message", () => {
  const server = [
    { id: `message:desktop-run-user:${RUN}`, kind: "user" as const, title: "Prompt", body: "Fă raportul", createdAt: "2026-12-05T10:00:00.500Z", relatedId: RUN, status: "neutral" as const },
    { id: `message:${steerId("m1")}`, kind: "user" as const, title: "Prompt", body: "Verifică și PDF-ul", createdAt: "2026-12-05T10:00:10.000Z", relatedId: null, status: "neutral" as const },
  ]
  const chat = liveChat()
  chat.deliver(delta("ALFA", "msg_1"))
  // The saved row is already listed; the steer route's local copy is not there yet.
  chat.deliver(delivered("m1"))
  chat.deliver(echo("m1", "item_user_2"))
  chat.deliver(delta("BETA", "msg_2"))
  assert.deepEqual(bodies(chat.entries(), server), ["user:Fă raportul", "assistant:ALFA", "user:Verifică și PDF-ul", "assistant:BETA"])
  chat.add(steer("m1", "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z"))
  assert.deepEqual(bodies(chat.entries(), server), ["user:Fă raportul", "assistant:ALFA", "user:Verifică și PDF-ul", "assistant:BETA"])
})

test("T03: the final message before the last fragment -- the late fragment does not write the answer twice", () => {
  const chat = liveChat()
  chat.deliver(delta("ALFA", "msg_1"))
  chat.add(steer("m1", "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z"))
  chat.deliver(delivered("m1"))
  chat.deliver(echo("m1", "item_user_2"))
  chat.deliver(delta("BE", "msg_2"))
  // The run ends with its final answer before the stream's last fragment reached the chat.
  chat.add(local({ id: LIVE_ID, role: "assistant", body: "BETA", createdAt: "2026-12-05T10:00:40.000Z", runId: RUN, status: "done" }))
  chat.deliver(delta("TA", "msg_2"))
  const shown = bodies(chat.entries())
  assert.equal(shown.join("\n").split("BETA").length - 1, 1, "BETA once")
  assert.equal(shown.join("\n").split("ALFA").length - 1, 1, "ALFA once")
  assert.deepEqual(shown, ["user:Fă raportul", "assistant:ALFA", "user:Verifică și PDF-ul", "assistant:BETA"])
})

test("T03: a late reading from the previous turn does not cut this turn's answer", () => {
  const before = steer("old", "Mesaj vechi", "2026-12-05T09:59:00.000Z")
  const oldSteer = { ...before, id: steerId("old", OLD_RUN) }
  const chat = liveChat([
    local({ id: "desktop-user-before", role: "user", body: "Cererea veche", createdAt: "2026-12-05T09:58:00.000Z", runId: OLD_RUN }),
    oldSteer,
    local({ id: "desktop-assistant-before", role: "assistant", body: "Gata.", createdAt: "2026-12-05T09:59:30.000Z", runId: OLD_RUN, status: "done" }),
  ])
  chat.deliver(delta("ALFA", "msg_1"))
  chat.deliver(pickedUp("old", OLD_RUN))
  chat.deliver(delta("BETA", "msg_2"))
  assert.equal(chat.entry().steerSegments, undefined, "a signal naming another run marks nothing on this one")
  assert.deepEqual(bodies(chat.entries()), [
    "user:Cererea veche", "user:Mesaj vechi", "assistant:Gata.", "user:Fă raportul", "assistant:ALFA\n\nBETA",
  ])
})

test("T03: history written by an older version (no cut, no marks) is shown whole, in the known order, nothing doubled", () => {
  const server = [
    { id: `message:desktop-run-user:${RUN}`, kind: "user" as const, title: "Prompt", body: "Fă raportul", createdAt: "2026-12-05T10:00:00.500Z", relatedId: RUN, status: "neutral" as const },
    { id: `message:${steerId("m1")}`, kind: "user" as const, title: "Prompt", body: "Verifică și PDF-ul", createdAt: "2026-12-05T10:00:10.000Z", relatedId: null, status: "neutral" as const },
    { id: `message:desktop-run-assistant:${RUN}`, kind: "agent" as const, title: "Codex", body: "ALFA\n\nBETA", createdAt: "2026-12-05T10:00:40.000Z", relatedId: RUN, status: "success" as const },
  ]
  assert.deepEqual(bodies([], server), ["user:Fă raportul", "user:Verifică și PDF-ul", "assistant:ALFA\n\nBETA"])
})
