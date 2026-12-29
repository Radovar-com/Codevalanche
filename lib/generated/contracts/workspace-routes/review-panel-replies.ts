// Generated from CV_COMPARE_SEARCH by generate-project-reads.mjs. Do not edit.
import { z } from "zod"
import { openReply } from "../../../core/keepExtras.ts"

export const selectiveApplyReply = z.strictObject({
  ok: z.literal(true),
  proposal: z.union([z.strictObject({
    action: z.enum(["none"]),
    path: z.string(),
    diffSha256: z.string(),
  }), z.strictObject({
    action: z.enum(["delete"]),
    path: z.string(),
    diffSha256: z.string(),
    receipt: z.record(z.string(), z.unknown()),
    expectedContentSha256: z.string(),
  }), z.strictObject({
    action: z.enum(["write","create"]),
    path: z.string(),
    diffSha256: z.string(),
    receipt: z.record(z.string(), z.unknown()),
    content: z.string(),
    expectedPreviousContentSha256: z.string(),
  })]),
})

export const studioPanelsReply = openReply({
  ok: z.literal(true),
  panels: openReply({
    previewSession: z.record(z.string(), z.unknown()),
    latestWorkspaceSnapshotId: z.string().nullable(),
    workspaceDurability: openReply({
      interruptedMutation: z.boolean(),
      journalStatus: z.enum(["clear","present","corrupt","unavailable"]),
      runId: z.string().nullable(),
      fileCount: z.number().int(),
      files: z.array(openReply({
        relativePath: z.string(),
        action: z.enum(["write","delete"]),
      })),
    }),
    activityLedgerReport: z.record(z.string(), z.unknown()),
  }),
})

export const runningReviewReply = openReply({
  ok: z.literal(true),
  runningReview: openReply({
    fileCount: z.number().int(),
    addedLineCount: z.number().int(),
    deletedLineCount: z.number().int(),
    firstChangedPath: z.string().nullable(),
    skippedFileCount: z.number().int().optional(),
    partialLineFileCount: z.number().int().optional(),
  }),
})
