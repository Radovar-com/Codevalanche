import { z } from "zod"
import { createSearchReplies } from "../../generated/contracts/workspace-routes/search-replies.ts"
import { createReplacementPlan, ReplacementPath, ReplacementMatchText } from "../../generated/contracts/workspace-routes/replacement-plan.ts"
import { workspaceSearchFoldPairs } from "../../generated/contracts/workspace-routes/search-fold.ts"

import {
  SEARCH_QUERY_UTF16,
  SEARCH_PATTERN_SCALARS,
  SEARCH_PATTERN_LIMIT,
  SEARCH_MATCH_LIMIT,
  SEARCH_FILE_MATCH_LIMIT,
} from "../../generated/contracts/wire-constants/wire-constants.ts"
import { normalizeCodevalancheWorkspaceRelativePath } from "./workspaceRelativePathContract.ts"

const SearchText = z.string().min(1).refine(text => !/[\ud800-\udfff]/u.test(text))
const SearchQuery = SearchText.refine(query => query.length <= SEARCH_QUERY_UTF16)
const SearchPatterns = z.array(SearchText.max(SEARCH_PATTERN_SCALARS)).max(SEARCH_PATTERN_LIMIT)

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)

export const CodevalancheWorkspaceSearchRequestSchema = z.object({
  query: SearchQuery,
  caseSensitive: z.boolean().prefault(false),
  wholeWord: z.boolean().prefault(false),
  includePatterns: SearchPatterns.prefault([]),
  excludePatterns: SearchPatterns.prefault([]),
  maxMatches: z.number().int().min(1).max(SEARCH_MATCH_LIMIT)
    .prefault(SEARCH_MATCH_LIMIT),
  maxMatchesPerFile: z.number().int().min(1).max(SEARCH_FILE_MATCH_LIMIT)
    .prefault(SEARCH_FILE_MATCH_LIMIT),
}).strict()

const CodevalancheWorkspaceReplacementSelectionSchema = z.object({
  path: ReplacementPath,
  preimageSha256: Sha256Schema,
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().positive(),
  byteStart: z.number().int().nonnegative(),
  byteEnd: z.number().int().positive(),
  matchText: ReplacementMatchText,
}).strict()

export type CodevalancheWorkspaceReplacementSelection = z.infer<
  typeof CodevalancheWorkspaceReplacementSelectionSchema
>

const Count = z.number().int().nonnegative()
const Positive = z.number().int().positive()
const Nonempty = z.string().min(1)
const ReplacementPlan = createReplacementPlan({ Count, Positive, Nonempty, SearchQuery, Sha256Schema })
const { SearchReply, Applied } = createSearchReplies({
  Count, Positive, Nonempty, Sha256Schema, SearchQuery, SearchText, SearchPatterns, ReplacementPlan,
})

export type CodevalancheWorkspaceSearchReport = z.infer<typeof SearchReply>["report"]
export type CodevalancheWorkspaceSearchFileGroup = CodevalancheWorkspaceSearchReport["files"][number]
type RequestedSearch = Omit<z.infer<typeof CodevalancheWorkspaceSearchRequestSchema>, "maxMatches" | "maxMatchesPerFile">

const folded = new Map<string, string>()
for (let i = 0; i < workspaceSearchFoldPairs.length; i += 2) {
  folded.set(workspaceSearchFoldPairs.charAt(i), workspaceSearchFoldPairs.charAt(i + 1))
}

function sameSearchText(actual: string, query: string, exact: boolean) {
  if (actual === query) return true
  if (exact || actual.length !== query.length) return false
  for (let i = 0; i < actual.length; i++) {
    const a = actual.charAt(i)
    const b = query.charAt(i)
    if (a !== b && (folded.get(a) ?? a) !== (folded.get(b) ?? b)) return false
  }
  return true
}

function samePatterns(received: string[], requested: string[]) {
  const values = [...new Set(requested.map(normalizeCodevalancheWorkspaceRelativePath).filter(Boolean))]
  return values.length === received.length && values.every((value, i) => value === received[i])
}

export function readWorkspaceSearchReport(value: unknown, workspaceId: string, input: RequestedSearch) {
  const reply = SearchReply.safeParse(value)
  if (!reply.success) return null
  const { report, workspaceId: echoed } = reply.data
  if ((echoed !== undefined && echoed !== workspaceId) || report.workspaceId !== workspaceId
    || report.query !== input.query || report.caseSensitive !== input.caseSensitive || report.wholeWord !== input.wholeWord
    || !samePatterns(report.includePatterns, input.includePatterns) || !samePatterns(report.excludePatterns, input.excludePatterns)
    || report.fileCount !== report.files.length || report.scannedFileCount < report.fileCount
    || report.truncated !== (report.truncationReason !== null)) return null

  const utf8 = new TextEncoder()
  const paths = new Set<string>()
  let count = 0
  for (const file of report.files) {
    if (paths.has(file.path) || file.matches.length !== file.matchCount || (file.truncated && !report.truncated)) return null
    paths.add(file.path)
    count += file.matchCount
    let end = 0, bytes = 0, minimumRawBytes = 0
    for (const match of file.matches) {
      // sizeBytes counts raw bytes, offsets address the decoded UTF-8 string.
      // Each invalid byte may become U+FFFD (one UTF-16 unit, three UTF-8 bytes).
      // A gap can save at most two bytes per replacement. An odd extra byte
      // still needs one byte on disk. A known hit can only save bytes at U+FFFD.
      const units = match.startOffset - end
      const gap = match.byteStart - bytes
      if (units < 0 || gap < units || gap > units * 3) return null
      const width = utf8.encode(match.matchText).length
      minimumRawBytes += units + (gap - units) % 2 + width - 2 * (match.matchText.match(/\ufffd/gu)?.length ?? 0)
      if (minimumRawBytes > file.sizeBytes) return null
      if (match.matchId !== `${file.path}:${match.startOffset}`
        || match.endOffset - match.startOffset !== match.matchText.length
        || match.byteEnd - match.byteStart !== width
        || match.previewMatchStart > match.previewMatchEnd || match.previewMatchEnd > match.linePreview.length
        || !sameSearchText(match.matchText, input.query, input.caseSensitive)) return null
      end = match.endOffset
      bytes = match.byteEnd
    }
  }
  return count === report.matchCount ? report : null
}

export type CodevalancheWorkspaceReplacementPlan = z.infer<typeof ReplacementPlan>

type SelectionInput = {
  query: string
  replacement: string
  selections: CodevalancheWorkspaceReplacementSelection[]
  dirtyPaths: string[]
}
export type ReplacementRequest =
  | (SelectionInput & { action: "plan" })
  | (SelectionInput & { action: "apply"; expectedPlanSha256: string })
  | { action: "undo"; undoSnapshotId: string; acknowledgeExternalChanges: boolean; reviewedStateSha256?: string }

// One outcome per selected file. A refusal must remain visible and cannot
// silently reduce the set of files offered for Apply.
function matchesSelection(plan: CodevalancheWorkspaceReplacementPlan, workspaceId: string, input: SelectionInput) {
  if (plan.workspaceId !== workspaceId || plan.query !== input.query || plan.replacement !== input.replacement
    || plan.fileCount !== plan.files.length || plan.selectedCount !== input.selections.length) return false
  const files = new Map<string, { hash: string; count: number }>()
  for (const selection of input.selections) {
    const path = normalizeCodevalancheWorkspaceRelativePath(selection.path)
    const group = files.get(path)
    if (group && group.hash !== selection.preimageSha256) return false
    files.set(path, { hash: selection.preimageSha256, count: (group?.count ?? 0) + 1 })
  }
  let matches = 0, delta = 0
  for (const file of plan.files) {
    const group = files.get(file.path)
    if (!group || group.hash !== file.preimageSha256 || group.count !== file.matchCount
      || file.nextSizeBytes - file.previousSizeBytes !== file.byteDelta) return false
    files.delete(file.path)
    matches += file.matchCount
    delta += file.byteDelta
  }
  for (const refusal of plan.refusals) if (!files.delete(refusal.path)) return false
  return files.size === 0 && plan.matchCount === matches && plan.totalByteDelta === delta
}

export type AppliedReplacement = z.infer<typeof Applied>

const Restored = z.object({
  ok: z.literal(true), undoSnapshotId: Nonempty, restoredPaths: z.array(Nonempty),
  code: z.never().optional(), error: z.never().optional(),
})
const ReplacementReply = z.object({
  ok: z.boolean().optional(), workspaceId: Nonempty.optional(), error: z.string().optional(), code: z.string().optional(),
  plan: z.unknown().optional(), result: z.unknown().optional(),
})
const Review = z.object({ divergedPaths: z.array(Nonempty).min(1), reviewedStateSha256: Sha256Schema })

function subset(paths: string[], allowed: readonly string[]) {
  const remaining = new Set(allowed)
  return paths.every(path => remaining.delete(path))
}

export function readWorkspaceReplacement(value: unknown, httpOk: boolean, workspaceId: string, body: ReplacementRequest, changedPaths: readonly string[] = []) {
  const envelope = ReplacementReply.safeParse(value)
  if (!envelope.success) return null
  const { ok, workspaceId: echoed, plan, result, code, error } = envelope.data
  if (echoed !== undefined && echoed !== workspaceId) return null
  const success = httpOk && ok && error === undefined && code === undefined
  if (body.action === "plan" && success) {
    const preview = ReplacementPlan.safeParse(plan)
    if (preview.success && matchesSelection(preview.data, workspaceId, body)) return { action: "plan", plan: preview.data } as const
  }
  if (body.action === "apply") {
    // A verification failure can follow actual writes. Preserve the receipt
    // for the reviewed plan, even when the response is an error.
    const receipt = Applied.safeParse(result)
    if (receipt.success) {
      const applied = receipt.data
      const changed = applied.plan.files.filter(file => file.preimageSha256 !== file.postimageSha256).map(file => file.path)
      // Older engines listed the full selection, including unchanged files.
      const all = applied.plan.files.map(file => file.path)
      const sameSet = (paths: string[]) => paths.length === applied.changedPaths.length && subset(applied.changedPaths, paths)
      if (!applied.plan.refusals.length && applied.plan.planSha256 === body.expectedPlanSha256
        && matchesSelection(applied.plan, workspaceId, body) && (sameSet(changed) || sameSet(all))) {
        if (success) return { action: "apply", result: applied } as const
        return { action: "failed", error, code, applied } as const
      }
    }
  }
  if (body.action === "undo" && success) {
    const restored = Restored.safeParse(result)
    if (restored.success && restored.data.undoSnapshotId === body.undoSnapshotId
      && subset(restored.data.restoredPaths, changedPaths)) return { action: "undo", result: restored.data } as const
  }
  if (!success && code === "undo_stale") {
    const review = Review.safeParse(value)
    if (body.action !== "undo" || ok || !review.success || !subset(review.data.divergedPaths, changedPaths)) {
      // An older engine can report a conflict without a review token. Keep
      // its error and the prior undo point, without offering a blind retry.
      return { action: "failed", error, code: "unknown" } as const
    }
    return { action: "failed", error, code, review: review.data } as const
  }
  return success ? null : { action: "failed", error, code } as const
}
