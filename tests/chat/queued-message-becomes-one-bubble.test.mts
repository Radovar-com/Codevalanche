/**
 * A queued message becomes its run's prompt while the owner watches. The queue
 * row, the run and the saved prompt reach the window by separate reads; whatever
 * comes first, the message stands in the conversation exactly once at each step.
 * Real modules: the queue's projection, the watched run's own bubble, the
 * conversation read model, and the selector the transcript draws the rows with.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { projectQueueSnapshotToRunPrompts } = await import("../../app/studio/_components/containers/agentChatQueueClientModel.ts")
const { buildAgentChatWatchedRunUserEntry } = await import("../../app/studio/_components/containers/agentChatWatchedRunLive.ts")
const { projectCodevalancheStudioConversationReadModel } = await import("../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts")
const { selectStudioQueuedRowsNotYetInConversation } = await import("../../app/studio/_components/codevalancheStudioComposerFollowUpQueueModel.ts")

type Snapshot = Parameters<typeof projectQueueSnapshotToRunPrompts>[0]
type LocalEntry = import("../../app/studio/_state/studioReducer.ts").StudioChatLocalEntry
type SavedEntry = import("../../lib/codevalanche/workspace/schemas/delivery.ts").CodevalancheWorkspaceConversationEntry
type AgentEvent = import("../../lib/agent/codevalancheAgentPlatformKernel.ts").CodevalancheAgentEvent

const WORDS = "Now the tests"
const TYPED_AT = "2026-12-23T10:00:00.400Z"
/** The turn before it ended later: the server dates the prompt at its own start. */
const STARTED_AT = "2026-12-23T10:00:02.100Z"
const MODEL = "codex:gpt"

const row = (rowId: string, delivery: Record<string, unknown> = { state: "pending" }) => ({
  rowId, revision: 1, snapshotSha256: "a".repeat(64), delivery,
  payload: { id: `draft_${rowId}`, body: WORDS, createdAt: TYPED_AT, attachments: [], modelId: MODEL, reasoningEffort: null, mode: "write",
    modelChoice: { connectionId: "conn", driverId: "codex", modelId: MODEL, harnessId: "codex" } },
})
const claimed = (rowId: string, run: string | null = null) => row(rowId, { state: "claimed", claimId: "c", claimantId: "backend-prompt-queue", startedAt: run && STARTED_AT, serverRunId: run })
const queue = (parts: Partial<Record<"rows" | "claims" | "steering", unknown[]>>, paused?: string) => ({
  workspaceId: "w", conversationId: "c", queueGeneration: "pqg_0", sequence: 1, dispatchPaused: Boolean(paused), dispatchPauseReason: paused,
  rows: [], claims: [], steering: [], migration: null, ...parts,
}) as unknown as Snapshot

/** The saved prompt, as the conversation route answers it and the client reads it. */
const prompt = (run: string, queueRowId?: string, createdAt = STARTED_AT): SavedEntry => ({
  id: `message:desktop-run-user:${run}`, kind: "user", title: "Prompt", body: WORDS, status: "neutral",
  changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [], relatedId: run, createdAt, ...(queueRowId ? { queueRowId } : {}),
})
const watched = (run: string, rowId: string) => buildAgentChatWatchedRunUserEntry({ runId: run, events: [{
  v: 1, runId: run, seq: 1, ts: STARTED_AT, kind: "run.started", payloadV: 1,
  payload: { workspace: { id: "w", rootRef: "local:/w", conversationId: "c",
    queueClaim: { rowId, claimantId: "backend-prompt-queue", claimId: "c", snapshotSha256: "a".repeat(64) },
    queueRequest: { prompt: WORDS, displayPrompt: WORDS, submittedAt: TYPED_AT, modelId: MODEL, mode: "write", attachmentIds: [] } } },
} as unknown as AgentEvent] })

function shown(snapshot: Snapshot, serverEntries: ReturnType<typeof prompt>[] = [], localEntries: (LocalEntry | null)[] = []) {
  const { turns } = projectCodevalancheStudioConversationReadModel({ serverEntries, localEntries: localEntries.filter((entry) => entry !== null) })
  const rows = selectStudioQueuedRowsNotYetInConversation(projectQueueSnapshotToRunPrompts(snapshot), turns)
  return { bubbles: turns.map((turn) => turn.runId), rows: rows.map((entry) => entry.queueRowId) }
}

test("the prompt is read before the queue: the message stands once at every step until the row is gone", () => {
  const waiting = queue({ rows: [row("pqr_1")] })
  assert.deepEqual(shown(waiting), { bubbles: [], rows: ["pqr_1"] })
  // The server wrote the prompt inside the claim's own start; this window still holds the queue read from before.
  assert.deepEqual(shown(waiting, [prompt("run_1", "pqr_1")]), { bubbles: ["run_1"], rows: [] })
  assert.deepEqual(shown(queue({ claims: [claimed("pqr_1")] }), [prompt("run_1", "pqr_1")]), { bubbles: ["run_1"], rows: [] })
  assert.deepEqual(shown(queue({ claims: [claimed("pqr_1", "run_1")] }), [prompt("run_1", "pqr_1")]), { bubbles: ["run_1"], rows: [] })
  assert.deepEqual(shown(queue({}), [prompt("run_1", "pqr_1")]), { bubbles: ["run_1"], rows: [] })
})

test("the queue is read before the prompt: the claimed message stays on screen until its prompt is there", () => {
  assert.deepEqual(shown(queue({ claims: [claimed("pqr_1")] })), { bubbles: [], rows: ["pqr_1"] })
  assert.deepEqual(shown(queue({ claims: [claimed("pqr_1", "run_1")] })), { bubbles: [], rows: ["pqr_1"] })
  // The watched run's first event draws its bubble before the saved prompt is read, then gives way to it.
  assert.deepEqual(shown(queue({ claims: [claimed("pqr_1")] }), [], [watched("run_1", "pqr_1")]), { bubbles: ["run_1"], rows: [] })
  assert.deepEqual(shown(queue({ claims: [claimed("pqr_1")] }), [prompt("run_1", "pqr_1")], [watched("run_1", "pqr_1")]), { bubbles: ["run_1"], rows: [] })
})

test("the start is refused, or the owner stops at that moment: the message is on screen once, and waits again", () => {
  // Claimed, no run was admitted, the claim is given back: waiting, or paused behind the Stop.
  assert.deepEqual(shown(queue({ claims: [claimed("pqr_1")] })), { bubbles: [], rows: ["pqr_1"] })
  assert.deepEqual(shown(queue({ rows: [row("pqr_1")] })), { bubbles: [], rows: ["pqr_1"] })
  assert.deepEqual(shown(queue({ rows: [row("pqr_1")] }, "stopped")), { bubbles: [], rows: ["pqr_1"] })
  // Stopped just after the start: the queue drops the row, the run's prompt keeps the words.
  assert.deepEqual(shown(queue({}, "stopped"), [prompt("run_1", "pqr_1")]), { bubbles: ["run_1"], rows: [] })
})

test("the same words twice are two messages, even typed at the same moment", () => {
  const snapshot = queue({ claims: [claimed("pqr_1", "run_1")], rows: [row("pqr_2")] })
  assert.deepEqual(shown(snapshot, [prompt("run_1", "pqr_1", TYPED_AT)]), { bubbles: ["run_1"], rows: ["pqr_2"] })
  assert.deepEqual(shown(queue({ rows: [row("pqr_1"), row("pqr_2")] }), [prompt("run_1", "pqr_1", TYPED_AT)]), { bubbles: ["run_1"], rows: ["pqr_2"] })
})

test("after a reload: the row that names its run finds a prompt saved before prompts named their row", () => {
  assert.deepEqual(shown(queue({ claims: [claimed("pqr_1", "run_1")] }), [prompt("run_1")]), { bubbles: ["run_1"], rows: [] })
})

test("a message a Steer is delivering is the live run's to show", () => {
  const steering = (outcome: string) => queue({ steering: [row("pqr_1", { state: "steering", steerId: "s", deliveryId: "d", runId: "run_0", outcome })] })
  assert.deepEqual(shown(steering("reserved")).rows, [])
  assert.deepEqual(shown(steering("unresolved")).rows, ["pqr_1"], "nobody can confirm it: it waits for the person")
})
