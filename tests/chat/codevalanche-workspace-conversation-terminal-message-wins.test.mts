import "../_helpers/declareTestRuntime.mts"
/**
 * Experiment §9.2: a turn's answer is written up to three times within 200 ms
 * by different writers (the stream that ran it, the Stop route, a recovery
 * read, the get_state reconciliation), each from the run state it read. Those
 * reads are not ordered with their writes: a writer that read the run while it
 * was still `interrupted` or partial can land AFTER the writer that read its
 * terminal state.
 *
 * The storage rule every write applies (`workspaceConversationMessageDedupe.ts`)
 * is "one row per message id; a later copy replaces an earlier one". The data
 * model already says which copy is the terminal one: the run's end writes the
 * row with its completed projection (`runtimeProvenance.projectionCompleted`,
 * with the native settlement it is bound to), and only a run with a terminal
 * event ever does. These cases ask what survives when an older body arrives
 * after that. Since F05 (owner, 9 Oct 2026) the end writes the row and its
 * receipt in ONE write (`commitWorkspaceConversationRunTerminalTurn`), so no
 * stale body can land between them.
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  appendWorkspaceConversationMessages,
  commitWorkspaceConversationRunTerminalTurn,
  completeWorkspaceConversationMessageRuntimeProjection,
  listWorkspaceConversationMessages,
  type CodevalancheWorkspaceConversationMessage,
  type CodevalancheWorkspaceConversationMessageInput,
} from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { planConversationMessageStorageDedupeToFixpoint } from "../../lib/codevalanche/workspace/workspaceConversationMessageDedupe.ts"
import { createWorkspaceConversation } from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { registerRepositoryImportResolution, withEnv } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const RUN_ID = "run_9_2"
const TERMINAL_BODY = "The parser now reads nested blocks.\n\nRun stopped."
const INTERRUPTED_BODY = "The run was interrupted before it produced an answer."
const PARTIAL_BODY = "The parser now reads"

const normalize = (value?: string | null) => value?.trim() || "default"

function assistantRow(body: string, overrides: Partial<CodevalancheWorkspaceConversationMessage> = {}): CodevalancheWorkspaceConversationMessage {
  return {
    id: `desktop-run-assistant:${RUN_ID}`,
    conversationId: "conversation_1",
    role: "assistant",
    title: "claude:claude-haiku-4-5",
    body,
    createdAt: "2026-10-09T10:00:03.000Z",
    modelId: "claude:claude-haiku-4-5",
    originConversationId: null,
    runId: RUN_ID,
    runStatus: null,
    runtimeProvenance: { v: 1, kind: "codevalanche_desktop_agent_run", runId: RUN_ID, role: "assistant" },
    ...overrides,
  }
}

const COMPLETED = {
  runtimeProvenance: {
    v: 1 as const, kind: "codevalanche_desktop_agent_run" as const, runId: RUN_ID, role: "assistant" as const,
    projectionCompleted: true as const,
  },
}

test("storage rule: a completed terminal row is not replaced by an older body with the same id", () => {
  for (const older of [INTERRUPTED_BODY, PARTIAL_BODY]) {
    const terminal = assistantRow(TERMINAL_BODY, COMPLETED)
    const stale = assistantRow(older, { createdAt: "2026-10-09T10:00:03.180Z" })
    const survivors = planConversationMessageStorageDedupeToFixpoint([terminal, stale], normalize)
    assert.equal(survivors.length, 1)
    assert.equal(survivors[0]!.message.body, TERMINAL_BODY, `the terminal answer survives a later "${older}"`)
    assert.deepEqual(survivors[0]!.message, terminal, "the terminal row is kept whole, receipt and stamps included")
    assert.equal(survivors[0]!.sourceIndex, 0)
  }
})

test("storage rule: a row that is not terminal is still replaced by a later copy", () => {
  // The H102 path depends on this: an interrupted turn written at recovery is
  // written again, terminal, when the run is later stopped.
  const interrupted = assistantRow(INTERRUPTED_BODY)
  const terminal = assistantRow(TERMINAL_BODY)
  const survivors = planConversationMessageStorageDedupeToFixpoint([interrupted, terminal], normalize)
  assert.deepEqual(survivors.map((survivor) => survivor.message.body), [TERMINAL_BODY])
})

async function withWorkspace<T>(run: (workspaceId: string, conversationId: string) => Promise<T>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-9-2-"))
  try {
    return await withEnv({
      CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "workspaces"),
      CODEVALANCHE_WORKSPACE_GIT_INIT: "0",
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, "user-data"),
    }, async () => {
      const workspace = await createCodevalancheWorkspace({ name: "9.2", templateId: "general_code_project" })
      const conversation = await createWorkspaceConversation({ workspaceId: workspace.id, title: "Turn" })
      return run(workspace.id, conversation.id)
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

function turn(conversationId: string, body: string, createdAt: string): CodevalancheWorkspaceConversationMessageInput[] {
  return [
    {
      id: `desktop-run-user:${RUN_ID}`, conversationId, role: "user", title: "Prompt",
      body: "Teach the parser nested blocks.", createdAt: "2026-10-09T10:00:00.000Z",
      modelId: "claude:claude-haiku-4-5", runId: RUN_ID,
    },
    {
      id: `desktop-run-assistant:${RUN_ID}`, conversationId, role: "assistant", title: "claude:claude-haiku-4-5",
      body, createdAt, modelId: "claude:claude-haiku-4-5", runId: RUN_ID,
    },
  ]
}

/** One writer, exactly as the desktop transcript writes a turn. */
async function write(workspaceId: string, conversationId: string, body: string, createdAt: string) {
  return appendWorkspaceConversationMessages({
    workspaceId, conversationId, trustPersistedRunStatus: true, trustRuntimeProvenance: true,
    messages: turn(conversationId, body, createdAt),
  })
}

async function storedAnswer(workspaceId: string, conversationId: string) {
  const rows = await listWorkspaceConversationMessages({ workspaceId, conversationId })
  assert.equal(rows.filter((row) => row.runId === RUN_ID && row.role === "assistant").length, 1, "one answer row per turn")
  return rows.find((row) => row.id === `desktop-run-assistant:${RUN_ID}`)!
}

test("three writers within 200 ms: the terminal answer that was completed stays saved", async () => {
  await withWorkspace(async (workspaceId, conversationId) => {
    // Writer 1, the stream that ran the turn: the terminal answer, then its
    // projection is completed (the run's end).
    await write(workspaceId, conversationId, TERMINAL_BODY, "2026-10-09T10:00:03.000Z")
    assert.equal(await completeWorkspaceConversationMessageRuntimeProjection({ workspaceId, conversationId, runId: RUN_ID }), true)
    // Writers 2 and 3 read the run earlier and land later: a recovery read that
    // saw it interrupted, and a partial answer.
    const late = await write(workspaceId, conversationId, INTERRUPTED_BODY, "2026-10-09T10:00:03.120Z")
    await write(workspaceId, conversationId, PARTIAL_BODY, "2026-10-09T10:00:03.190Z")

    const answer = await storedAnswer(workspaceId, conversationId)
    assert.equal(answer.body, TERMINAL_BODY)
    assert.equal(answer.runtimeProvenance?.projectionCompleted, true)
    assert.equal(answer.createdAt, "2026-10-09T10:00:03.000Z")
    assert.equal(late.some((row) => row.role === "assistant"), false, "the stale answer is reported as not retained")
  })
})

test("the run's end writes its answer with the receipt: a stale copy before or after it is never completed", async () => {
  await withWorkspace(async (workspaceId, conversationId) => {
    // A writer that read the run interrupted lands first; the run's end then
    // commits the terminal answer and its receipt in one write -- there is no
    // moment between the two for a stale body to land in.
    await write(workspaceId, conversationId, INTERRUPTED_BODY, "2026-10-09T10:00:02.900Z")
    const committed = await commitWorkspaceConversationRunTerminalTurn({
      workspaceId, conversationId, runId: RUN_ID, messages: turn(conversationId, TERMINAL_BODY, "2026-10-09T10:00:03.000Z"),
    })
    assert.equal(committed.projectionCompleted, true)
    const answer = await storedAnswer(workspaceId, conversationId)
    assert.equal(answer.body, TERMINAL_BODY)
    assert.equal(answer.createdAt, "2026-10-09T10:00:03.000Z")
    assert.equal(answer.runtimeProvenance?.projectionCompleted, true)

    await write(workspaceId, conversationId, PARTIAL_BODY, "2026-10-09T10:00:03.190Z")
    assert.equal((await storedAnswer(workspaceId, conversationId)).body, TERMINAL_BODY)
  })
})

test("completing without the terminal answer in hand keeps the row's own body", async () => {
  await withWorkspace(async (workspaceId, conversationId) => {
    await write(workspaceId, conversationId, TERMINAL_BODY, "2026-10-09T10:00:03.000Z")
    assert.equal(await completeWorkspaceConversationMessageRuntimeProjection({ workspaceId, conversationId, runId: RUN_ID }), true)
    const answer = await storedAnswer(workspaceId, conversationId)
    assert.equal(answer.body, TERMINAL_BODY)
    assert.equal(answer.runtimeProvenance?.projectionCompleted, true)
  })
})

test("an interrupted answer written first is replaced by the terminal one", async () => {
  await withWorkspace(async (workspaceId, conversationId) => {
    await write(workspaceId, conversationId, INTERRUPTED_BODY, "2026-10-09T10:00:01.000Z")
    await write(workspaceId, conversationId, TERMINAL_BODY, "2026-10-09T10:00:03.000Z")
    await completeWorkspaceConversationMessageRuntimeProjection({ workspaceId, conversationId, runId: RUN_ID })
    const answer = await storedAnswer(workspaceId, conversationId)
    assert.equal(answer.body, TERMINAL_BODY)
    assert.equal(answer.runtimeProvenance?.projectionCompleted, true)
  })
})
