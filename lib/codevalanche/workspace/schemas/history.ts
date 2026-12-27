import {
  SNAPSHOT_INVALID_IDS,
  SNAPSHOT_WARNINGS,
  SNAPSHOT_INVALID_ENTRIES,
  SNAPSHOT_CLEANUP_INCOMPLETE,
  SNAPSHOT_RESTORE_ACTION,
  SNAPSHOT_RESTORE_OPERATION,
  SNAPSHOT_REVIEW_KIND,
  SNAPSHOT_REVIEW_STALE,
  SNAPSHOT_REVIEW_REQUIRED,
} from "../../../generated/contracts/wire-constants/wire-constants.ts"
import { z } from "zod"
import type { runningReviewReply } from "../../../generated/contracts/workspace-routes/review-panel-replies.ts"
import { fileReply } from "../../../generated/contracts/workspace-routes/file-snapshot-replies.ts"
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
    code: z.literal(SNAPSHOT_INVALID_ENTRIES),
    invalidEntryCount: z.number().int().positive(),
    invalidSnapshotIds: z.array(z.string().min(1)).max(SNAPSHOT_INVALID_IDS),
    omittedInvalidEntryCount: z.number().int().nonnegative(),
  }).strict(),
  z.object({
    code: z.literal(SNAPSHOT_CLEANUP_INCOMPLETE),
    evictedCount: z.number().int().positive(),
    evictedSnapshotIds: z.array(z.string().min(1)).min(1).max(40),
    cleanupFailedSnapshotIds: z.array(z.string().min(1)).min(1).max(40),
  }).strict(),
])



export type CodevalancheWorkspaceSnapshotWarning = z.infer<
  typeof CodevalancheWorkspaceSnapshotWarningSchema
>



export const CodevalancheWorkspaceSnapshotConflictAuthoritySchema = z.object({
  kind: z.literal(SNAPSHOT_REVIEW_KIND),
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
  warnings: z.array(CodevalancheWorkspaceSnapshotWarningSchema).max(SNAPSHOT_WARNINGS).prefault([]),
})



export type CodevalancheWorkspaceSnapshotIndex = z.infer<typeof CodevalancheWorkspaceSnapshotIndexSchema>



const CodevalancheWorkspaceCompareSideSchema = z.enum(["current", "snapshot"])

const CodevalancheWorkspaceCompareRefSchema = z.object({
  type: CodevalancheWorkspaceCompareSideSchema,
  snapshotId: z.string().min(1).nullable(),
  label: z.string().min(1),
})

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
  beforeSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  afterSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  diffSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  hunks: z.array(CodevalancheWorkspaceFileDiffHunkSchema).max(64).optional(),
})

const CodevalancheWorkspaceCompareSummarySchema = z.object({
  addedFileCount: z.number().int().nonnegative(),
  removedFileCount: z.number().int().nonnegative(),
  modifiedFileCount: z.number().int().nonnegative(),
  unchangedFileCount: z.number().int().nonnegative(),
  changedFileCount: z.number().int().nonnegative(),
})

export const CodevalancheWorkspaceCompareResultSchema = z.object({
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

export type CodevalancheWorkspaceRunningReview =
  | z.infer<typeof runningReviewReply>["runningReview"]
  | CodevalancheWorkspaceCompareResult

// Read each path separately. Historic reports can omit the version and
// supporting snapshot, without losing the verification of other paths.
const reviewed = fileReply.Reviewed.body.shape
const check = reviewed.result.shape.fileChecks.unwrap().element
const restoreFile = check.extend({ path: check.shape.path.min(1) }).strip()
const recovery = reviewed.result.shape.recoveryReport
const restoreReport = recovery.omit({ version: true }).extend({
  surfaces: recovery.shape.surfaces.element.pick({ surface: true, state: true }).array(),
})
const restoreEnvelope = z.object({
  ok: reviewed.ok.optional().catch(false), result: z.unknown().optional(),
  code: z.string().optional().catch(undefined),
  errorCode: z.string().optional().catch(undefined),
  error: z.string().optional().catch(undefined),
  conflict: z.object({ code: z.string(), reviewedConflictAuthority: z.unknown() }).optional().catch(undefined),
})
const restoreResult = z.object({ recoveryReport: z.unknown().optional(), fileChecks: z.unknown().optional() })

/** A damaged path removes the success verdict, never its readable neighbours. */
export function readSnapshotRestoreReply(raw: unknown) {
  const { result, ...body } = restoreEnvelope.catch({ ok: false }).parse(raw)
  if (result === undefined) return { ...body, result: undefined }
  const parsed = restoreResult.safeParse(result)
  const report = restoreReport.safeParse(parsed.data?.recoveryReport)
  const filesystem = report.data?.surfaces.filter(row => row.surface === "filesystem")
  const checks = parsed.data?.fileChecks
  const fileChecks: z.infer<typeof restoreFile>[] = []
  let valid = checks === undefined || Array.isArray(checks)
  if (Array.isArray(checks)) for (const rawFile of checks) {
    const file = restoreFile.safeParse(rawFile)
    if (file.success) fileChecks.push(file.data)
    if (!file.data?.verified) valid = false
  }
  const verified = valid && report.data?.operation === SNAPSHOT_RESTORE_OPERATION && report.data.result === "full"
    && report.data.completedIntendedScope && filesystem?.length === 1 && filesystem[0].state === "verified"
  return { ...body, result: { verified, fileChecks } }
}

export function snapshotRestoreRequest(authority?: CodevalancheWorkspaceSnapshotConflictAuthority) {
  return { action: SNAPSHOT_RESTORE_ACTION, ...(authority ? { reviewedConflictAuthority: authority } : {}) }
}

export function isSnapshotReviewCode(code: string) {
  return code === SNAPSHOT_REVIEW_REQUIRED || code === SNAPSHOT_REVIEW_STALE
}
