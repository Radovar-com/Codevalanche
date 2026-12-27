/**
 * Writes conversations for the seed scripts, in the plain files the engine
 * reads: `.creator/conversations.json`, the one-file message ledger
 * `.creator/conversation-messages.json` (the engine moves it into its own
 * store the first time it opens the project) and `.creator/agent-loops.json`.
 *
 * Only for throwaway or demo projects that no running app has open: nothing
 * here takes the engine's locks.
 */
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

const CONVERSATIONS = "conversations.json"
const MESSAGES = "conversation-messages.json"
const RUNS = "agent-loops.json"

function change(workspace, name, field, update) {
  const file = path.join(workspace.rootDir, ".creator", name)
  const rows = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8"))[field] : []
  const next = update(rows)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify({ workspaceId: workspace.id, [field]: next }, null, 2)}\n`)
}

/** The id the engine gives the same message or run, so unread marks agree with it. */
function activityId(conversationId, message) {
  const [kind, logicalId] = message.runId ? ["run", message.runId] : ["message", message.id]
  return `cwa_${createHash("sha256").update(JSON.stringify({ version: 1, conversationId, kind, logicalId })).digest("hex")}`
}

/**
 * @param {{ id: string, rootDir: string }} workspace
 * @param {{ title: string, modelId?: string | null, automation?: { automationId: string, kind: string } | null, projectlessTask?: boolean }} input
 */
export function createConversation(workspace, { title, modelId = null, automation = null, projectlessTask = false }) {
  const now = new Date().toISOString()
  const id = `cwc_${randomUUID()}`
  // The engine refuses a title over 120 characters.
  const conversation = {
    id, workspaceId: workspace.id, title: [...title].slice(0, 120).join(""), titleSource: "user", pinned: false, archived: false,
    createdAt: now, updatedAt: now, lastRunId: null, lastActivityId: null, lastActivityOrder: null, readAt: null, modelId,
    automationProvenance: automation ? { version: 1, ...automation } : null,
    projectlessTaskBinding: projectlessTask
      ? { conversationId: id, workspaceId: workspace.id, workspaceRootDir: workspace.rootDir, managed: true }
      : null,
  }
  change(workspace, CONVERSATIONS, "conversations", (rows) => [...rows, conversation])
  return conversation
}

export function updateConversation(workspace, conversationId, patch) {
  change(workspace, CONVERSATIONS, "conversations", (rows) => rows.map((row) => row.id === conversationId ? { ...row, ...patch } : row))
}

export function archiveConversation(workspace, conversationId) {
  const archivedAt = new Date().toISOString()
  updateConversation(workspace, conversationId, {
    archived: true, updatedAt: archivedAt,
    archiveRecord: {
      archivedAt, reason: "manual", inactiveDays: null, originWorkspaceId: workspace.id,
      originWorkspaceName: workspace.name, originWorkspaceRootDir: workspace.rootDir, originProjectless: false,
    },
  })
}

export function markConversationRead(workspace, conversationId) {
  updateConversation(workspace, conversationId, { readAt: new Date().toISOString() })
}

export function appendMessages(workspace, conversationId, messages) {
  change(workspace, MESSAGES, "messages", (rows) => [...rows, ...messages.map((message) => ({ conversationId, runId: null, ...message }))])
  const last = messages.at(-1)
  if (!last) return
  updateConversation(workspace, conversationId, {
    updatedAt: new Date().toISOString(),
    lastActivityId: activityId(conversationId, last),
    lastActivityOrder: `${new Date(last.createdAt).toISOString()}|${last.role === "assistant" ? 1 : 0}|${activityId(conversationId, last)}`,
    ...(last.runId ? { lastRunId: last.runId, lastRunFailed: last.runStatus === "failed" } : {}),
  })
}

export function recordRun(workspace, run) {
  change(workspace, RUNS, "runs", (rows) => [...rows, run])
}
