import type { ZodType } from "zod"

import type {
  CodevalancheWorkspaceAgentToolHistory,
  CodevalancheWorkspaceAgentToolHistoryEntry,
  CodevalancheWorkspaceAgentToolInvocation,
} from "./workspaceSchemas.ts"
import {
  CodevalancheWorkspaceAgentToolHistoryEntrySchema,
  CodevalancheWorkspaceAgentToolHistorySchema,
} from "./workspaceSchemas.ts"
import { resolveWorkspaceSessionActorMetadata } from "./workspaceActorMetadata.ts"
import { createBoundedJsonLedger } from "./workspaceLedger.ts"
import { AGENT_TOOL_HISTORY_SHARE_LEASE_POLICY } from "./workspaceShareLeaseProtocol.ts"
import { isCodevalancheWorkspaceAgentReadablePath } from "./workspacePathPolicy.ts"

const WORKSPACE_AGENT_TOOL_HISTORY_FILENAME = "agent-tools.json"
const WORKSPACE_AGENT_TOOL_HISTORY_MAX_ENTRIES = 120

const agentToolHistoryLedger = createBoundedJsonLedger<
  CodevalancheWorkspaceAgentToolHistoryEntry,
  CodevalancheWorkspaceAgentToolHistory
>({
  relativePath: `.creator/${WORKSPACE_AGENT_TOOL_HISTORY_FILENAME}`,
  publicationPolicy: AGENT_TOOL_HISTORY_SHARE_LEASE_POLICY,
  entrySchema: CodevalancheWorkspaceAgentToolHistoryEntrySchema,
  max: WORKSPACE_AGENT_TOOL_HISTORY_MAX_ENTRIES,
  document: {
    schema: CodevalancheWorkspaceAgentToolHistorySchema as unknown as ZodType<CodevalancheWorkspaceAgentToolHistory>,
    getEntries: (document) => document.entries,
    build: ({ workspaceId, entries, previousDocument }) => ({
      workspaceId: workspaceId ?? previousDocument?.workspaceId ?? "legacy:unknown",
      entries,
    }),
  },
})

export async function readWorkspaceAgentToolHistory(input: {
  workspaceId: string
  workspaceRoot: string
}): Promise<CodevalancheWorkspaceAgentToolHistory> {
  const history = await agentToolHistoryLedger.readDocument(input)
  return {
    ...history,
    entries: history.entries
      .filter((entry) => !containsProtectedWorkspacePath(entry.input))
      .map((entry) => ({
        ...entry,
        changedPaths: entry.changedPaths.filter(isCodevalancheWorkspaceAgentReadablePath),
      })),
  }
}

export async function recordWorkspaceAgentToolInvocation(input: {
  workspaceId: string
  workspaceRoot: string
  invocation: CodevalancheWorkspaceAgentToolInvocation
}) {
  const entry = CodevalancheWorkspaceAgentToolHistoryEntrySchema.parse(toHistoryEntry({
    ...input.invocation,
    ...resolveWorkspaceSessionActorMetadata(),
  }))
  let persisted = entry
  await agentToolHistoryLedger.update({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
    updater: entries => {
      const existing = entries.find(candidate => candidate.id === entry.id)
      if (!existing) return [...entries, entry]
      if (stableInvocationPayload(existing) !== stableInvocationPayload(entry)) {
        throw new Error(`workspace_agent_tool_history_id_conflict:${entry.id}`)
      }
      persisted = existing
      return entries
    },
  })

  return persisted
}

function stableInvocationPayload(entry: CodevalancheWorkspaceAgentToolHistoryEntry) {
  const { requestId: _requestId, ...payload } = entry
  return JSON.stringify(payload)
}

function toHistoryEntry(
  invocation: CodevalancheWorkspaceAgentToolInvocation,
): CodevalancheWorkspaceAgentToolHistoryEntry {
  return {
    id: invocation.id,
    workspaceId: invocation.workspaceId,
    toolName: invocation.toolName,
    status: invocation.status,
    summary: invocation.summary,
    writeAccess: invocation.writeAccess,
    changedPaths: invocation.changedPaths,
    input: invocation.input,
    startedAt: invocation.startedAt,
    completedAt: invocation.completedAt,
    durationMs: invocation.durationMs,
    actorUserId: invocation.actorUserId,
    actorTenantId: invocation.actorTenantId,
    requestId: invocation.requestId,
    authProvider: invocation.authProvider,
    entitlementSource: invocation.entitlementSource,
  }
}

function containsProtectedWorkspacePath(value: unknown, key = ""): boolean {
  if (typeof value === "string") {
    return /path(?:s)?$/i.test(key) && !isCodevalancheWorkspaceAgentReadablePath(value)
  }
  if (Array.isArray(value)) {
    return value.some((entry) => containsProtectedWorkspacePath(entry, key))
  }
  if (!value || typeof value !== "object") {
    return false
  }
  return Object.entries(value).some(([childKey, childValue]) =>
    containsProtectedWorkspacePath(childValue, childKey)
  )
}
