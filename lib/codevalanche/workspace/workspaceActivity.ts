import { randomUUID } from "node:crypto"

import type {
  CodevalancheWorkspaceActivity,
  CodevalancheWorkspaceActivityActor,
  CodevalancheWorkspaceActivityEntry,
  CodevalancheWorkspaceActivityMetadata,
  CodevalancheWorkspaceActivitySource,
} from "./workspaceSchemas.ts"
import {
  CodevalancheWorkspaceActivityEntrySchema,
  CodevalancheWorkspaceActivitySchema,
} from "./workspaceSchemas.ts"
import type { CodevalancheWorkspaceAssistantFileChange } from "./workspaceSchemas.ts"
import { resolveWorkspaceSessionActorMetadata } from "./workspaceActorMetadata.ts"
import { createBoundedJsonLedger } from "./workspaceLedger.ts"
import { memoizeCodevalancheWorkspaceRead } from "./workspaceRequestReadMemo.ts"

const WORKSPACE_ACTIVITY_FILENAME = "activity.json"
const WORKSPACE_ACTIVITY_MAX_ENTRIES = 80

const activityLedger = createBoundedJsonLedger<
  CodevalancheWorkspaceActivityEntry,
  CodevalancheWorkspaceActivity
>({
  relativePath: `.creator/${WORKSPACE_ACTIVITY_FILENAME}`,
  entrySchema: CodevalancheWorkspaceActivityEntrySchema,
  max: WORKSPACE_ACTIVITY_MAX_ENTRIES,
  dedupKey: (entry) => entry.id,
  document: {
    schema: CodevalancheWorkspaceActivitySchema,
    getEntries: (document) => document.entries,
    build: ({ workspaceId, entries, previousDocument }) => ({
      workspaceId: workspaceId ?? previousDocument?.workspaceId ?? "legacy:unknown",
      entries,
    }),
  },
})

export function readWorkspaceActivity(input: {
  workspaceId: string
  workspaceRoot: string
}): Promise<CodevalancheWorkspaceActivity> {
  return readWorkspaceActivityVersioned(input).then((read) => read.activity)
}

/**
 * The activity ledger with the version of exactly the bytes it was parsed from
 * (`BoundedJsonLedger.readDocumentVersioned`), for a reader that keys derived
 * work on it. Read twice per Studio render (conversation report, activity
 * ledger); memoised inside a render's read-memo scope, a plain read outside one.
 */
export function readWorkspaceActivityVersioned(input: {
  workspaceId: string
  workspaceRoot: string
}): Promise<{ activity: CodevalancheWorkspaceActivity; version: string }> {
  return memoizeCodevalancheWorkspaceRead(
    `workspace-activity:${input.workspaceId}:${input.workspaceRoot}`,
    async () => {
      const read = await activityLedger.readDocumentVersioned(input)
      return { activity: backfillActivityActorMetadata(read.document), version: read.version }
    },
  )
}

function backfillActivityActorMetadata(activity: CodevalancheWorkspaceActivity): CodevalancheWorkspaceActivity {
  return {
    ...activity,
    entries: activity.entries.map((entry) => ({
      ...entry,
      actorUserId: entry.actorUserId || "legacy:unknown",
      actorTenantId: entry.actorTenantId || "legacy:unknown",
      requestId: entry.requestId || "legacy:unknown",
      authProvider: entry.authProvider || "legacy:unknown",
      entitlementSource: entry.entitlementSource || "legacy:unknown",
    })),
  }
}

export async function recordWorkspaceActivity(input: {
  id?: string
  workspaceId: string
  workspaceRoot: string
  source: CodevalancheWorkspaceActivitySource
  actor: CodevalancheWorkspaceActivityActor
  summary: string
  fileChanges: CodevalancheWorkspaceAssistantFileChange[]
  turnId?: string | null
  createdAt?: string
  metadata?: CodevalancheWorkspaceActivityMetadata
}): Promise<CodevalancheWorkspaceActivityEntry> {
  const createdAt = input.createdAt || new Date().toISOString()
  const entry: CodevalancheWorkspaceActivityEntry = {
    id: input.id || `cwae_${randomUUID()}`,
    workspaceId: input.workspaceId,
    source: input.source,
    actor: input.actor,
    summary: input.summary,
    fileChanges: input.fileChanges,
    turnId: input.turnId ?? null,
    createdAt,
    ...(input.metadata ? { metadata: input.metadata } : {}),
    ...resolveWorkspaceSessionActorMetadata(),
  }

  let persistedEntry = entry
  await activityLedger.update({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
    updater: (entries) => {
      const existing = entries.find((candidate) => candidate.id === entry.id)
      if (!existing) return [...entries, entry]
      if (stableActivityPayload(existing) !== stableActivityPayload(entry)) {
        throw new Error(`codevalanche_workspace_activity_id_conflict:${entry.id}`)
      }
      persistedEntry = existing
      return entries
    },
  })

  return persistedEntry
}

function stableActivityPayload(entry: CodevalancheWorkspaceActivityEntry) {
  const {
    actorUserId: _actorUserId,
    actorTenantId: _actorTenantId,
    requestId: _requestId,
    authProvider: _authProvider,
    entitlementSource: _entitlementSource,
    ...payload
  } = entry
  return stableJson(payload)
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  if (!value || typeof value !== "object") return JSON.stringify(value) ?? "null"
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
    .join(",")}}`
}
