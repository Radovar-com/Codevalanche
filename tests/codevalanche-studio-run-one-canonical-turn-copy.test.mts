// FIRST, and it must stay first: these cases drive the real workspace store,
// which resolves a tenant through the identity adapter.
import "./_helpers/declareTestRuntime.mts"
import "./_helpers/codevalancheTestSandboxIsolate.mts"
/**
 * Lot G — G3 (TR-08, trace audit): one copy of a finished turn, the server's.
 *
 * At the end of a turn the server writes `desktop-run-assistant:<runId>`: the
 * answer plus "## Changed files", the Q84 receipt, the emptied-file note and
 * the no-git line. A watching window then POSTs its own
 * `desktop-assistant-<draftId>` with the same run id and the answer only.
 *
 * What the audit missed: since 05f23451f (17 Sep), the conversation ledger
 * keeps the server's copy over any other copy of the same run and role
 * whenever it is written (`dedupeWorkspaceConversationMessagesForStorage`).
 * The Studio's later copy is dropped there, which the first case pins. What
 * was left is a ledger written before that rule and not rewritten since: both
 * rows are still on disk, and the report preferred the Studio's
 * (`pickPreferredConversationMessage`), hiding the receipts. The report now
 * applies the storage rule too (second case), and the Studio shows one row.
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"
import { projectCodevalancheStudioConversationReadModel } from "../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"
import type { StudioChatLocalEntry } from "../app/studio/_state/studioReducer.ts"
import { buildWorkspaceConversationReport } from "../lib/codevalanche/workspace/workspaceConversation.ts"
import { appendWorkspaceConversationMessages } from "../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { createWorkspaceConversation } from "../lib/codevalanche/workspace/workspaceConversations.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { createCodevalancheWorkspace } from "../lib/codevalanche/workspace/workspaceStore.ts"

registerRepositoryImportResolution()

const RUN_ID = "run_tr08"
const ANSWER = "I updated the notes."
const SERVER_BODY = [ANSWER, "## Changed files\n- `notes.md`", "An emptied file was restored: notes.md"].join("\n\n")

async function withWorkspace<T>(run: (workspace: { id: string; rootDir: string }, conversationId: string) => Promise<T>): Promise<T> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-tr08-"))
  const previousRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = root
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  try {
    const workspace = await createCodevalancheWorkspace({ name: "TR-08", templateId: "general_code_project" })
    const conversation = await createWorkspaceConversation({ workspaceId: workspace.id })
    return await run(workspace, conversation.id)
  } finally {
    if (previousRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(root, { recursive: true, force: true })
  }
}

function serverCopy(conversationId: string) {
  return {
    id: `desktop-run-assistant:${RUN_ID}`, conversationId, role: "assistant" as const, title: "claude-code:probe",
    body: SERVER_BODY, createdAt: "2026-09-26T08:00:30.000Z", modelId: "claude-code:probe", runId: RUN_ID,
  }
}

function studioCopy(conversationId: string) {
  return {
    id: "desktop-assistant-draft_tr08", conversationId, role: "assistant" as const, title: "Assistant",
    body: ANSWER, createdAt: "2026-09-26T08:00:31.000Z", modelId: "claude-code:probe", runId: RUN_ID,
  }
}

async function assertOneServerAssistantRow(workspaceId: string, conversationId: string) {
  const report = await buildWorkspaceConversationReport(workspaceId, conversationId)
  const assistantEntries = report.entries.filter((entry) => entry.kind === "agent" && entry.relatedId === RUN_ID)
  assert.deepEqual(assistantEntries.map((entry) => entry.id), [`message:desktop-run-assistant:${RUN_ID}`])
  assert.match(String(assistantEntries[0]!.body), /## Changed files/u)
  assert.match(String(assistantEntries[0]!.body), /An emptied file was restored/u)

  // A watching window still holds its live entries for the same run.
  const local: StudioChatLocalEntry[] = [
    { id: "desktop-user-draft_tr08", role: "user", title: "You", body: "Update the notes.", createdAt: "2026-09-26T08:00:00.000Z", modelId: "claude-code:probe", runId: RUN_ID },
    { ...studioCopy(conversationId) },
  ]
  const model = projectCodevalancheStudioConversationReadModel({ serverEntries: report.entries, localEntries: local })
  const assistantTurns = model.turns.filter((turn) =>
    turn.serverEntry ? turn.serverEntry.kind === "agent" && turn.serverEntry.relatedId === RUN_ID : turn.localEntry?.role === "assistant")
  assert.equal(assistantTurns.length, 1, "one assistant row for the run")
  assert.equal(assistantTurns[0]!.serverEntry?.id, `message:desktop-run-assistant:${RUN_ID}`, "and it is the server's, with the receipts")
}

test("written today: the ledger keeps the server's copy, and the Studio's later copy is dropped", async () => {
  await withWorkspace(async (workspace, conversationId) => {
    await appendWorkspaceConversationMessages({
      workspaceId: workspace.id, conversationId, trustPersistedRunStatus: true, trustRuntimeProvenance: true,
      messages: [serverCopy(conversationId)],
    })
    // The messages route trusts no provenance.
    await appendWorkspaceConversationMessages({ workspaceId: workspace.id, conversationId, messages: [studioCopy(conversationId)] })
    await assertOneServerAssistantRow(workspace.id, conversationId)
  })
})

test("a ledger written before the storage rule still shows the server's copy", async () => {
  await withWorkspace(async (workspace, conversationId) => {
    // Both rows on disk, as builds before 17 Sep wrote them: the server's
    // first, the watching window's POST after it.
    const ledgerPath = resolveCodevalancheWorkspaceInternalMetadataPath(workspace.rootDir, ".creator/conversation-messages.json")
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
    const canonical = {
      ...serverCopy(conversationId), originConversationId: null, runStatus: null,
      runtimeProvenance: { v: 1, kind: "codevalanche_desktop_agent_run", runId: RUN_ID, role: "assistant" },
    }
    const posted = { ...studioCopy(conversationId), originConversationId: null, runStatus: null }
    await fs.writeFile(ledgerPath, JSON.stringify({ workspaceId: workspace.id, messages: [canonical, posted] }), "utf8")
    await assertOneServerAssistantRow(workspace.id, conversationId)
  })
})
