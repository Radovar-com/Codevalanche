import { z } from "zod"
import fs from "node:fs/promises"
import { createBoundedJsonLedger } from "./workspaceLedger.ts"
import { getTenantWorkspaceDirectory } from "./workspaceStoragePaths.ts"
import { getCurrentCodevalancheWorkspaceTenantContext } from "./workspaceTenantContext.ts"
import { notFoundAuthzError } from "../session/sessionErrors.ts"
import { hasCodevalancheWorkspaceInternalMetadataSidecar } from "./workspaceInternalMetadataPath.ts"
import { memoizeCodevalancheWorkspaceRead } from "./workspaceRequestReadMemo.ts"

const recordSchema = z.object({ conversationId: z.string().min(1).max(96), projectId: z.string(), deletedAt: z.string().datetime(), runIds: z.array(z.string()) })
export const workspaceArchiveDeletionLedger = createBoundedJsonLedger<z.infer<typeof recordSchema>>({
  relativePath: ".creator/archive-deletions.json", entrySchema: recordSchema,
  max: Number.MAX_SAFE_INTEGER, dedupKey: (row) => row.conversationId,
  rejectExistingBlankSource: true,
  document: { schema: z.array(recordSchema), getEntries: (records) => records, build: ({ entries }) => entries },
})
export async function readWorkspaceArchiveDeletionRecords(workspaceId: string, tenantId = getCurrentCodevalancheWorkspaceTenantContext().tenantId) {
  const workspaceRoot = getTenantWorkspaceDirectory(tenantId, workspaceId)
  return readWorkspaceArchiveDeletionRecordsAtRoot({ workspaceId, workspaceRoot })
}
/**
 * Trusted readers already resolved their root; use the identical contained metadata scope.
 *
 * One answer per request (N30, 13 Oct). The session door, the conversation
 * listing, the message reads and the agent-loop history each asked for this
 * file: 3 reads for one activity-context GET, 7 for one transcript page. Inside
 * a read memo the first answer serves the rest; outside one (every writer, every
 * mutation, the deletion that appends to this ledger) it is the plain read. Keyed
 * by both inputs exactly as given: the lstat gate below answers per root, so two
 * roots that reach the same file are not assumed to answer alike.
 */
export function readWorkspaceArchiveDeletionRecordsAtRoot(input: { workspaceId: string; workspaceRoot: string }): Promise<z.infer<typeof recordSchema>[]> {
  const { workspaceId, workspaceRoot } = input
  return memoizeCodevalancheWorkspaceRead(`archive-deletions:${workspaceId}:${workspaceRoot}`, async () => {
    try { await fs.lstat(workspaceRoot) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !hasCodevalancheWorkspaceInternalMetadataSidecar(workspaceRoot)) return []
      throw error
    }
    return workspaceArchiveDeletionLedger.read({ workspaceId, workspaceRoot })
  })
}
export async function assertWorkspaceConversationNotPermanentlyDeleted(workspaceId: string, conversationId: string, tenantId?: string) {
  if ((await readWorkspaceArchiveDeletionRecords(workspaceId, tenantId)).some((row) => row.conversationId === conversationId)) {
    throw notFoundAuthzError("Conversation not found.")
  }
}
