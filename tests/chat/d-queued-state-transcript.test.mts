/**
 * Mandate "ordinea mesajelor" (5 Dec 2026), A2 / T05 (transcript part), agent D.
 *
 *  - A harness that can only queue (Gemini CLI, Grok, DeepSeek, ACP, local
 *    models -- `followUp.delivery: "unsupported"`) keeps a message sent while
 *    it works in the queue. The transcript says so with the real state,
 *    "Queued" / "În coadă", in every locale -- apart from a message a running
 *    Claude Code or Codex turn took ("Read by the agent" once it is read).
 *  - When the next turn starts with it, it is in the conversation once.
 *  - A late echo of the previous run belongs to that run: it does not cut the
 *    answer of the run now streaming.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { presentCodevalancheStudioMidRunQueuedRow, presentCodevalancheStudioMidRunSteer } = await import("../../app/studio/_components/codevalancheStudioMidRunMessageModel.ts")
const { resolveCodevalancheHarnessLiveInputCapability } = await import("../../lib/ai/codevalancheHarnessRegistry.ts")
const { selectStudioQueuedRowsNotYetInConversation } = await import("../../app/studio/_components/codevalancheStudioComposerFollowUpQueueModel.ts")
const { projectCodevalancheStudioConversationReadModel } = await import("../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts")
const { applyAgentChatDesktopProtocolStreamEvent, createAgentChatHarnessTelemetry } = await import("../../app/studio/_components/containers/agentChatRunEventHandlers.ts")
const { studioReducer } = await import("../../app/studio/_state/studioReducer.ts")
const { translateCodevalancheStudio } = await import("../../lib/localization/codevalancheStudioLocalization.ts")

type StudioState = import("../../app/studio/_state/studioReducer.ts").StudioState
type StudioChatState = import("../../app/studio/_state/studioReducer.ts").StudioChatState
type StudioChatLocalEntry = import("../../app/studio/_state/studioReducer.ts").StudioChatLocalEntry
type AgentEvent = import("../../lib/agent/codevalancheAgentPlatformKernel.ts").CodevalancheAgentEvent

test("A2: which harness takes a message into the running turn, and which can only queue it", () => {
  assert.equal(resolveCodevalancheHarnessLiveInputCapability("claude-code").steer, true)
  assert.equal(resolveCodevalancheHarnessLiveInputCapability("codex").steer, true)
  for (const queueOnly of ["gemini-cli", "grok", "deepseek-harness", "acp"]) {
    assert.equal(resolveCodevalancheHarnessLiveInputCapability(queueOnly).steer, false, `${queueOnly} can only queue`)
  }
})

test("A2: a message that can only wait in the queue says 'Queued' -- not the line of a message the agent took", () => {
  const queued = presentCodevalancheStudioMidRunQueuedRow({ state: "queued", firstHeld: false, canRetry: true })
  assert.equal(queued.line, translateCodevalancheStudio("studio.core.queuedFollowUpStateQueued"))
  assert.equal(queued.line, "Queued")
  assert.equal(queued.faded, false, "it is the person's message, at full strength")
  assert.equal(queued.canEdit, false)
  const taken = presentCodevalancheStudioMidRunSteer({ state: "picked_up" })
  assert.notEqual(taken.line, queued.line, "taken and waiting read differently")
  // While it is leaving the queue (sending, sent) it no longer waits.
  assert.equal(presentCodevalancheStudioMidRunQueuedRow({ state: "sending", firstHeld: false, canRetry: true }).line, "")
})

test("A2: the 'Queued' words exist in all 18 locales (Romanian: 'În coadă')", async () => {
  const { readdirSync, readFileSync } = await import("node:fs")
  const dir = new URL("../../lib/localization/bundles/", import.meta.url)
  const bundles = readdirSync(dir).filter((name) => /^[a-z]{2}[A-Za-z]*Studio\.ts$/u.test(name))
  const found = bundles.filter((name) => /"studio\.core\.queuedFollowUpStateQueued":\s*"[^"]+"/u.test(readFileSync(new URL(name, dir), "utf8")))
  assert.equal(found.length, 18)
  assert.match(readFileSync(new URL("roStudio.ts", dir), "utf8"), /"studio\.core\.queuedFollowUpStateQueued":\s*"În coadă"/u)
})

test("A2: when the next turn starts with the queued message, it is in the conversation once", () => {
  const row = { id: "q1", queueRowId: "pqr_1", body: "Verifică și PDF-ul", createdAt: "2026-12-05T10:00:10.000Z" }
  const turns = projectCodevalancheStudioConversationReadModel({
    serverEntries: [],
    localEntries: [
      { id: "u1", role: "user", title: "You", body: "Fă raportul", createdAt: "2026-12-05T10:00:00.000Z", modelId: "", runId: "run_1" },
      { id: "a1", role: "assistant", title: "Gemini", body: "ALFA", createdAt: "2026-12-05T10:00:01.000Z", modelId: "", runId: "run_1", status: "done" },
      // The queue started the next turn with the row's words, stamped when the person sent it.
      { id: "u2", role: "user", title: "You", body: "Verifică și PDF-ul", createdAt: "2026-12-05T10:00:10.000Z", modelId: "", runId: "run_2", queueRowId: "pqr_1" },
    ],
  }).turns
  const stillQueued = selectStudioQueuedRowsNotYetInConversation([row], turns)
  const shown = turns.filter((turn) => turn.body === row.body).length + stillQueued.length
  assert.equal(shown, 1)
})

test("A2: a late echo of the previous run's message does not cut the answer of the run now streaming", () => {
  const RUN = "run_2"
  const OLD = "run_1"
  const liveId = "desktop-assistant-2"
  const oldSteer: StudioChatLocalEntry = { id: `desktop-run-steer:${OLD}:m_old`, role: "user", title: "You", body: "Mesaj vechi", createdAt: "2026-12-05T09:59:00.000Z", modelId: "", runId: null } as StudioChatLocalEntry
  let state = {
    chat: {
      runningElapsedMs: 0, runningStatusLabel: "",
      localEntries: [
        { id: "u1", role: "user", title: "You", body: "Cererea veche", createdAt: "2026-12-05T09:58:00.000Z", modelId: "", runId: OLD },
        oldSteer,
        { id: "a1", role: "assistant", title: "Codex", body: "Gata.", createdAt: "2026-12-05T09:59:30.000Z", modelId: "", runId: OLD, status: "done" },
        { id: "u2", role: "user", title: "You", body: "Fă raportul", createdAt: "2026-12-05T10:00:00.000Z", modelId: "", runId: RUN },
        { id: liveId, role: "assistant", title: "Codex", body: "", createdAt: "2026-12-05T10:00:01.000Z", modelId: "", runId: RUN, status: "responding" },
      ],
    },
  } as unknown as StudioState
  const telemetry = createAgentChatHarnessTelemetry()
  let seq = 0
  const deliver = (runId: string, chunk: string) => applyAgentChatDesktopProtocolStreamEvent({
    conversationKey: "c", assistantEntryId: liveId, telemetry,
    event: { v: 1, runId, seq: ++seq, ts: "2026-12-05T10:00:00.000Z", kind: "tool.stdout", payloadV: 1, payload: { capabilityId: "external_agent.run", chunk: `${chunk}\n` } } as AgentEvent,
    getConversationChatState: () => state.chat as StudioChatState,
    dispatchChatActionForConversation: (_key: string, action: Parameters<typeof studioReducer>[1]) => { state = studioReducer(state, action) },
  })
  deliver(RUN, JSON.stringify({ format: "codevalanche.assistant_delta.v1", source: "codex_app_server", itemId: "msg_1", text: "ALFA", done: false }))
  // The previous run's Codex echo, arriving late on its own run.
  deliver(OLD, JSON.stringify({
    schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex", eventType: "item/completed",
    raw: { type: "item/completed", item: { type: "userMessage", id: "item_old", clientId: "m_old", content: [{ type: "text", text: "Mesaj vechi" }] } },
  }))
  deliver(RUN, JSON.stringify({ format: "codevalanche.assistant_delta.v1", source: "codex_app_server", itemId: "msg_2", text: "BETA", done: false }))
  const live = (state.chat as StudioChatState).localEntries.find((entry) => entry.id === liveId)!
  assert.equal(live.steerSegments, undefined)
})
