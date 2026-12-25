// 23 Dec 2026: at Stop the agent gives back a message it took and never read. It waits in the queue,
// and the chat does not go on showing it as sent.
import assert from "node:assert/strict"
import test from "node:test"

import { projectQueueSnapshotToRunPrompts, type QueueAuthoritySnapshot } from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import { createInitialStudioState, studioReducer, type StudioChatRunLocalEntry } from "../../app/studio/_state/studioReducer.ts"

const SENT = "desktop-run-steer:run_1:m1"
const row = (idempotencyKey: string): QueueAuthoritySnapshot["rows"][number] => ({
  rowId: "pqr_1", revision: 1, snapshotSha256: "sha", actor: "local-user", createdAt: "2026-12-23T00:00:00.000Z", updatedAt: "2026-12-23T00:00:00.000Z",
  idempotencyKey, held: true, payload: { id: "back_1", conversationId: "default", body: "and also this", createdAt: "2026-12-23T00:00:00.000Z", workspaceRevision: "rev-1",
    attachments: [], modelId: "claude-fable-5", reasoningEffort: "medium", mode: "chat" },
})
const snapshot = (rows: QueueAuthoritySnapshot["rows"]): QueueAuthoritySnapshot => ({
  workspaceId: "ws", conversationId: "default", queueGeneration: "pqg_1", sequence: 5, dispatchPaused: false, rows, claims: [], migration: null, capabilities: { liveInterjection: false },
})
const entry = (id: string, body: string): StudioChatRunLocalEntry => ({ id, role: "user", title: "You", body, createdAt: "2026-12-23T00:00:00.000Z", modelId: "claude-fable-5" })
const start = () => createInitialStudioState({} as Parameters<typeof createInitialStudioState>[0])
const sent = (state: ReturnType<typeof start>) => state.chat.localEntries.map(({ id }) => id)

test("a message given back at Stop is shown once: in the queue, not as sent", () => {
  const prompts = projectQueueSnapshotToRunPrompts(snapshot([row(`steer-withdrawn:${SENT}`)]))
  assert.deepEqual(prompts[0]?.queueDelivery, { state: "paused", held: true, returnedMessageId: SENT })
  let state = studioReducer(start(), { type: "chat/addLocalEntries", entries: [entry(SENT, "and also this"), entry("desktop-run-steer:run_1:m2", "and also this")] })
  state = studioReducer(state, { type: "chat/setQueuedPrompts", prompts })
  assert.deepEqual(sent(state), ["desktop-run-steer:run_1:m2"], "the same words sent as another message stay")
  // Sent from the queue later: a late answer about the first time still does not bring it back.
  state = studioReducer(state, { type: "chat/setQueuedPrompts", prompts: [] })
  state = studioReducer(state, { type: "chat/addLocalEntries", entries: [entry(SENT, "and also this")] })
  assert.deepEqual(sent(state), ["desktop-run-steer:run_1:m2"])
})

test("a held row that was never sent hides nothing", () => {
  const prompts = projectQueueSnapshotToRunPrompts(snapshot([row("enqueue:1")]))
  assert.deepEqual(prompts[0]?.queueDelivery, { state: "paused", held: true })
  let state = studioReducer(start(), { type: "chat/addLocalEntries", entries: [entry(SENT, "words")] })
  state = studioReducer(state, { type: "chat/setQueuedPrompts", prompts })
  assert.deepEqual(sent(state), [SENT])
})
