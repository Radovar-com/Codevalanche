import { createHash } from "node:crypto"

import { DEFAULT_WORKSPACE_CONVERSATION_ID } from "./workspaceConversationTypes.ts"

const CODEVALANCHE_WORKSPACE_CONVERSATION_ACTIVITY_VERSION = 1

export function isNewWorkspaceConversationActivity(previousId: string | null, previousOrder: string | null, nextId: string | null, nextOrder: string | null): boolean {
  return nextId !== previousId || (nextId !== null && previousOrder?.split("|")[1] === "0" && nextOrder?.split("|")[1] === "1")
}

export function buildWorkspaceConversationActivityMutationLockKey(input: {
  workspaceId: string
  conversationId?: string | null
}) {
  const workspaceId = input.workspaceId.trim()
  if (!workspaceId) {
    throw new Error("Cannot lock conversation activity for an empty workspace id.")
  }
  return `${workspaceId}:conversation-message-activity:${normalizeActivityConversationId(input.conversationId)}`
}

export function deriveWorkspaceConversationRunActivityId(input: {
  conversationId?: string | null
  runId: string
}) {
  return buildWorkspaceConversationActivityId({
    conversationId: normalizeActivityConversationId(input.conversationId),
    kind: "run",
    logicalId: normalizeRequiredActivityId(input.runId, "run"),
  })
}

export function deriveWorkspaceConversationMessageActivityId(input: {
  conversationId?: string | null
  messageId: string
  runId?: string | null
}) {
  // Every native agent run is one logical activity across its user and terminal records.
  const runId = input.runId?.trim()
  if (runId) {
    return deriveWorkspaceConversationRunActivityId({
      conversationId: input.conversationId,
      runId,
    })
  }

  return buildWorkspaceConversationActivityId({
    conversationId: normalizeActivityConversationId(input.conversationId),
    kind: "message",
    logicalId: normalizeRequiredActivityId(input.messageId, "message"),
  })
}

export function deriveWorkspaceConversationActivityOrder(input: {
  activityId: string
  createdAt: string
  phase: "started" | "terminal"
}) {
  const timestamp = new Date(input.createdAt).toISOString()
  const phaseRank = input.phase === "terminal" ? "1" : "0"
  return `${timestamp}|${phaseRank}|${normalizeRequiredActivityId(input.activityId, "message")}`
}

function buildWorkspaceConversationActivityId(input: {
  conversationId: string
  kind: "message" | "run"
  logicalId: string
}) {
  const digest = createHash("sha256")
    .update(JSON.stringify({
      version: CODEVALANCHE_WORKSPACE_CONVERSATION_ACTIVITY_VERSION,
      conversationId: input.conversationId,
      kind: input.kind,
      logicalId: input.logicalId,
    }))
    .digest("hex")
  return `cwa_${digest}`
}

function normalizeActivityConversationId(value?: string | null) {
  return value?.trim() || DEFAULT_WORKSPACE_CONVERSATION_ID
}

function normalizeRequiredActivityId(value: string, label: "message" | "run") {
  const normalized = value.trim()
  if (!normalized) {
    throw new Error(`Cannot derive conversation activity from an empty ${label} id.`)
  }
  return normalized
}
