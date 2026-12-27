// Generated from CV_COMPARE_SEARCH by generate-project-reads.mjs. Do not edit.
import { z } from "zod"
import type { createReplacementPlan } from "./replacement-plan.ts"
import { openReply } from "../../../core/keepExtras.ts"
import { SEARCH_MATCH_LIMIT, SEARCH_FILE_MATCH_LIMIT } from "../wire-constants/wire-constants.ts"

export function createSearchReplies({ Count, Positive, Nonempty, Sha256Schema, SearchQuery, SearchText, SearchPatterns, ReplacementPlan }: {
  Count: z.ZodNumber; Positive: z.ZodNumber; Nonempty: z.ZodString; Sha256Schema: z.ZodString
  SearchQuery: z.ZodString; SearchText: z.ZodString; SearchPatterns: z.ZodArray<z.ZodString>
  ReplacementPlan: ReturnType<typeof createReplacementPlan>
}) {
  const SearchReply = z.object({
    "ok": z.literal(true),
    "workspaceId": Nonempty.optional(),
    "report": openReply({
      "workspaceId": Nonempty,
      "query": SearchQuery,
      "caseSensitive": z.boolean(),
      "wholeWord": z.boolean(),
      "includePatterns": SearchPatterns,
      "excludePatterns": SearchPatterns,
      "files": z.array(openReply({
        "path": Nonempty,
        "contentSha256": Sha256Schema,
        "sizeBytes": Count,
        "matchCount": Positive,
        "matches": z.array(openReply({
          "byteStart": Count,
          "byteEnd": Positive,
          "startOffset": Count,
          "endOffset": Positive,
          "lineNumber": Positive,
          "columnNumber": Positive,
          "matchText": SearchText,
          "matchId": Nonempty,
          "linePreview": z.string(),
          "previewMatchStart": Count,
          "previewMatchEnd": Count,
        })).min(1).max(SEARCH_FILE_MATCH_LIMIT),
        "truncated": z.boolean(),
      })).max(SEARCH_MATCH_LIMIT),
      "fileCount": Count,
      "matchCount": Count.max(SEARCH_MATCH_LIMIT),
      "scannedFileCount": Count,
      "truncated": z.boolean(),
      "truncationReason": z.enum(["match_cap","file_match_cap"]).nullable(),
      "skippedFiles": z.array(openReply({
        "path": Nonempty,
        "reason": Nonempty,
      })),
      "generatedAt": Nonempty,
    }),
    error: z.never().optional(),
  })
  const Applied = z.object({
    "ok": z.literal(true),
    "runId": Nonempty,
    "undoSnapshotId": Nonempty,
    "plan": ReplacementPlan,
    "changedPaths": z.array(Nonempty).min(1),
  })
  return { SearchReply, Applied }
}
