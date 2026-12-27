import { z } from "zod"
import { CodevalancheWorkspaceAssistantFileChangeSchema, CodevalancheWorkspaceSessionActorMetadataSchema } from "./shared.ts"

// Workspace activity, provenance, snapshot, and compare schemas.
const CodevalancheWorkspaceActivitySourceSchema = z.enum([
  "workspace_create",
  "file_save",
  "assistant_turn",
  "ai_usage",
  "agent_tool",
  "agent_coordination",
  "snapshot_restore",
  "file_operation",
])



export type CodevalancheWorkspaceActivitySource = z.infer<typeof CodevalancheWorkspaceActivitySourceSchema>



const CodevalancheWorkspaceActivityActorSchema = z.enum([
  "system",
  "user",
  "assistant",
])



export type CodevalancheWorkspaceActivityActor = z.infer<typeof CodevalancheWorkspaceActivityActorSchema>



const CodevalancheWorkspaceAgentCoordinationDiffLineSchema = z.object({
  type: z.enum(["context", "add", "remove"]),
  content: z.string().max(240),
})

const CodevalancheWorkspaceAgentCoordinationDiffHunkSchema = z.object({
  header: z.string().min(1).max(160),
  lines: z.array(CodevalancheWorkspaceAgentCoordinationDiffLineSchema).max(12),
})

export const CodevalancheWorkspaceAgentCoordinationFileDiffSchema = z.object({
  path: z.string().min(1).max(260),
  hunks: z.array(CodevalancheWorkspaceAgentCoordinationDiffHunkSchema).max(3),
})



export type CodevalancheWorkspaceAgentCoordinationFileDiff = z.infer<
  typeof CodevalancheWorkspaceAgentCoordinationFileDiffSchema
>



const CodevalancheWorkspaceActivityMetadataSchema = z.object({
  projectsAction: z.unknown().optional(),
  coordination: z.object({
    changedFileDiffs: z.array(CodevalancheWorkspaceAgentCoordinationFileDiffSchema).max(5),
  }).optional(),
}).passthrough()



export type CodevalancheWorkspaceActivityMetadata = z.infer<typeof CodevalancheWorkspaceActivityMetadataSchema>



export const CodevalancheWorkspaceActivityEntrySchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  source: CodevalancheWorkspaceActivitySourceSchema,
  actor: CodevalancheWorkspaceActivityActorSchema,
  summary: z.string().min(1),
  fileChanges: z.array(CodevalancheWorkspaceAssistantFileChangeSchema),
  turnId: z.string().min(1).nullable(),
  createdAt: z.string().datetime(),
  metadata: CodevalancheWorkspaceActivityMetadataSchema.optional(),
}).merge(CodevalancheWorkspaceSessionActorMetadataSchema)



export type CodevalancheWorkspaceActivityEntry = z.infer<typeof CodevalancheWorkspaceActivityEntrySchema>



export const CodevalancheWorkspaceActivitySchema = z.object({
  workspaceId: z.string().min(1),
  entries: z.array(CodevalancheWorkspaceActivityEntrySchema),
})



export type CodevalancheWorkspaceActivity = z.infer<typeof CodevalancheWorkspaceActivitySchema>




const CodevalancheWorkspaceSnapshotFileSchema = CodevalancheWorkspaceAssistantFileChangeSchema.extend({
  content: z.string().nullable(),
})



export type CodevalancheWorkspaceSnapshotFile = z.infer<typeof CodevalancheWorkspaceSnapshotFileSchema>



export const CodevalancheWorkspaceSnapshotSummarySchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  source: CodevalancheWorkspaceActivitySourceSchema,
  actor: CodevalancheWorkspaceActivityActorSchema,
  summary: z.string().min(1),
  changedPaths: z.array(z.string().min(1)).min(1),
  fileCount: z.number().int().positive(),
  turnId: z.string().min(1).nullable(),
  createdAt: z.string().datetime(),
  detailSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).merge(CodevalancheWorkspaceSessionActorMetadataSchema)



export type CodevalancheWorkspaceSnapshotSummary = z.infer<typeof CodevalancheWorkspaceSnapshotSummarySchema>



export const CodevalancheWorkspaceSnapshotDetailSchema = CodevalancheWorkspaceSnapshotSummarySchema.extend({
  files: z.array(CodevalancheWorkspaceSnapshotFileSchema).min(1),
})



export type CodevalancheWorkspaceSnapshotDetail = z.infer<typeof CodevalancheWorkspaceSnapshotDetailSchema>



const CodevalancheWorkspaceSnapshotRetentionReceiptSchema = z.object({
  evictedCount: z.number().int().positive(),
  evictedSnapshotIds: z.array(z.string().min(1)).min(1).max(40),
  cleanupState: z.enum(["complete", "incomplete"]),
  cleanupFailedSnapshotIds: z.array(z.string().min(1)).max(40),
}).strict()



export type CodevalancheWorkspaceSnapshotRetentionReceipt = z.infer<
  typeof CodevalancheWorkspaceSnapshotRetentionReceiptSchema
>



const CodevalancheWorkspaceSnapshotWarningSchema = z.discriminatedUnion("code", [
  z.object({
    code: z.literal("snapshot_index_entries_invalid"),
    invalidEntryCount: z.number().int().positive(),
    invalidSnapshotIds: z.array(z.string().min(1)).max(20),
    omittedInvalidEntryCount: z.number().int().nonnegative(),
  }).strict(),
  z.object({
    code: z.literal("snapshot_retention_cleanup_incomplete"),
    evictedCount: z.number().int().positive(),
    evictedSnapshotIds: z.array(z.string().min(1)).min(1).max(40),
    cleanupFailedSnapshotIds: z.array(z.string().min(1)).min(1).max(40),
  }).strict(),
])



export type CodevalancheWorkspaceSnapshotWarning = z.infer<
  typeof CodevalancheWorkspaceSnapshotWarningSchema
>



export const CodevalancheWorkspaceSnapshotConflictAuthoritySchema = z.object({
  kind: z.literal("reviewed_snapshot_conflicts"),
  workspaceId: z.string().min(1),
  snapshotId: z.string().min(1),
  snapshotDetailSha256: z.string().regex(/^[a-f0-9]{64}$/),
  conflicts: z.array(z.object({
    path: z.string().min(1),
    expectedCurrentContentSha256: z.union([
      z.string().regex(/^[a-f0-9]{64}$/),
      z.literal("absent"),
    ]),
  }).strict()),
}).strict()



export type CodevalancheWorkspaceSnapshotConflictAuthority = z.infer<
  typeof CodevalancheWorkspaceSnapshotConflictAuthoritySchema
>



export const CodevalancheWorkspaceSnapshotIndexSchema = z.object({
  workspaceId: z.string().min(1),
  snapshots: z.array(CodevalancheWorkspaceSnapshotSummarySchema),
  retentionReceipt: CodevalancheWorkspaceSnapshotRetentionReceiptSchema.nullable().prefault(null),
  warnings: z.array(CodevalancheWorkspaceSnapshotWarningSchema).max(50).prefault([]),
})



export type CodevalancheWorkspaceSnapshotIndex = z.infer<typeof CodevalancheWorkspaceSnapshotIndexSchema>



const CodevalancheWorkspaceCompareSideSchema = z.enum(["current", "snapshot"])

const CodevalancheWorkspaceCompareRefSchema = z.object({
  type: CodevalancheWorkspaceCompareSideSchema,
  snapshotId: z.string().min(1).nullable(),
  label: z.string().min(1),
})



export type CodevalancheWorkspaceCompareRef = z.infer<typeof CodevalancheWorkspaceCompareRefSchema>



const CodevalancheWorkspaceFileDiffStatusSchema = z.enum([
  "added",
  "removed",
  "modified",
  "unchanged",
])

const CodevalancheWorkspaceFileDiffLineSchema = z.object({
  type: z.enum(["context", "add", "remove"]),
  value: z.string(),
  sourceLine: z.number().int().positive().nullable().optional(),
})



export type CodevalancheWorkspaceFileDiffLine = z.infer<typeof CodevalancheWorkspaceFileDiffLineSchema>



const CodevalancheWorkspaceFileDiffHunkSchema = z.object({
  id: z.string().regex(/^hunk_[a-f0-9]{32}$/),
  header: z.string().min(1).max(96),
  oldStart: z.number().int().nonnegative(),
  oldCount: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newCount: z.number().int().nonnegative(),
  lines: z.array(CodevalancheWorkspaceFileDiffLineSchema).max(1024),
  truncated: z.boolean(),
})



export type CodevalancheWorkspaceFileDiffHunk = z.infer<typeof CodevalancheWorkspaceFileDiffHunkSchema>



export const CodevalancheWorkspaceFileDiffSchema = z.object({
  path: z.string().min(1),
  status: CodevalancheWorkspaceFileDiffStatusSchema,
  beforeLineCount: z.number().int().nonnegative(),
  afterLineCount: z.number().int().nonnegative(),
  lineDelta: z.number().int(),
  previewLines: z.array(CodevalancheWorkspaceFileDiffLineSchema),
  addedLineCount: z.number().int().nonnegative().optional(),
  deletedLineCount: z.number().int().nonnegative().optional(),
  lineCountsUnavailable: z.boolean().optional(),
  /** Shown as added, but the file may be older: there is no text to go back to. */
  baselineUnknown: z.boolean().optional(),
  beforeSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  afterSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  diffSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  hunks: z.array(CodevalancheWorkspaceFileDiffHunkSchema).max(64).optional(),
})



export type CodevalancheWorkspaceFileDiff = z.infer<typeof CodevalancheWorkspaceFileDiffSchema>



const CodevalancheWorkspaceCompareSummarySchema = z.object({
  addedFileCount: z.number().int().nonnegative(),
  removedFileCount: z.number().int().nonnegative(),
  modifiedFileCount: z.number().int().nonnegative(),
  unchangedFileCount: z.number().int().nonnegative(),
  changedFileCount: z.number().int().nonnegative(),
})

const CodevalancheWorkspaceCompareResultSchema = z.object({
  workspaceId: z.string().min(1),
  base: CodevalancheWorkspaceCompareRefSchema,
  target: CodevalancheWorkspaceCompareRefSchema,
  summary: CodevalancheWorkspaceCompareSummarySchema,
  files: z.array(CodevalancheWorkspaceFileDiffSchema),
  skippedFileCount: z.number().int().nonnegative().optional(),
  skippedFiles: z.array(z.object({ path: z.string(), reason: z.string() })).optional(),
  createdAt: z.string().datetime(),
})



export type CodevalancheWorkspaceCompareResult = z.infer<typeof CodevalancheWorkspaceCompareResultSchema>

export type CodevalancheWorkspaceRunningReviewSummary = {
  fileCount: number
  addedLineCount: number
  deletedLineCount: number
  firstChangedPath: string | null
  skippedFileCount?: number
  partialLineFileCount?: number
}

export type CodevalancheWorkspaceRunningReview =
  | CodevalancheWorkspaceRunningReviewSummary
  | CodevalancheWorkspaceCompareResult
