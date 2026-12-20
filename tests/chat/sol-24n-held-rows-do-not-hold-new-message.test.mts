// SOL-24n 0009 (drum-sol-b on 1.1.74.10, capture Repara-Claude-08): two grey
// "Paused" rows left by an older build held a fresh Coordinator message for
// 45 s and more. The queue authority now holds the rows that waited in a paused
// queue when a new message arrives (`held: true`) and goes on with the new one.
// Here: the Studio shows a held row as Paused with Retry, never sends it on its
// own, and does not tell the person that the new message is held.
import assert from "node:assert/strict"
import test from "node:test"

import {
  projectQueueSnapshotToPrompts,
  resolveAgentChatQueueHold,
  resolveAgentChatQueuePauseReason,
  selectAgentChatQueuedPromptHead,
  type QueueAuthoritySnapshot,
} from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import { projectQueueSnapshotToRunPrompts } from "../../app/studio/_components/containers/agentChatQueueClientModel.ts"
import type { StudioChatPromptDraft } from "../../app/studio/_state/studioReducer.ts"

function draft(id: string, body: string): StudioChatPromptDraft {
  return {
    id, conversationId: "default", body, createdAt: "2026-11-24T00:00:00.000Z", workspaceRevision: "rev-1",
    attachments: [], modelId: "claude-fable-5", reasoningEffort: "medium", mode: "chat",
  }
}

function row(id: string, body: string, held?: boolean): QueueAuthoritySnapshot["rows"][number] {
  return {
    rowId: `pqr_${id}`, revision: 1, snapshotSha256: `sha_${id}`, actor: "local-user",
    createdAt: "2026-11-24T00:00:00.000Z", updatedAt: "2026-11-24T00:00:00.000Z", idempotencyKey: `enqueue:${id}`,
    payload: draft(id, body), ...(held ? { held } : {}),
  }
}

// The queue as the authority returns it after the new message: no longer paused,
// the two old rows held, the new one waiting its turn.
const after: QueueAuthoritySnapshot = {
  workspaceId: "ws", conversationId: "default", queueGeneration: "pqg_1", sequence: 5, dispatchPaused: false,
  rows: [row("old-1", "Reply exactly GATA.", true), row("old-2", "Start exactly one agent now…", true), row("new", "Send it this correction now")],
  claims: [], migration: null, capabilities: { liveInterjection: false },
}

for (const [name, project] of [["prompts", projectQueueSnapshotToPrompts], ["run prompts", projectQueueSnapshotToRunPrompts]] as const) {
  test(`SOL-24n 0009 (${name}): held rows read Paused, the new message reads queued`, () => {
    const prompts = project(after)
    assert.deepEqual(prompts.map((prompt) => prompt.queueDelivery), [
      { state: "paused", held: true }, { state: "paused", held: true }, { state: "queued" },
    ])
  })
}

test("SOL-24n 0009: the next message to send is the new one, never a held row", () => {
  const head = selectAgentChatQueuedPromptHead(projectQueueSnapshotToPrompts(after))
  assert.equal(head?.id, "new")
})

test("SOL-24n 0009: rows held behind the new message do not make it read as held", () => {
  const prompts = projectQueueSnapshotToPrompts(after)
  assert.equal(resolveAgentChatQueueHold({ before: prompts.slice(0, 2), after: prompts }), null)
  assert.equal(resolveAgentChatQueuePauseReason(prompts), null)
  // A queue paused by a Stop still holds what joins it.
  const stopped = projectQueueSnapshotToPrompts({ ...after, dispatchPaused: true, dispatchPauseReason: "stopped" })
  assert.equal(resolveAgentChatQueueHold({ before: [], after: stopped }), "paused")
})
