import { z } from "zod"

import type { CodevalancheWorkspaceInventorySkipReason } from "./workspaceInventoryContract.ts"

const CODEVALANCHE_WORKSPACE_SEARCH_MAX_MATCHES = 500
const CODEVALANCHE_WORKSPACE_SEARCH_MAX_MATCHES_PER_FILE = 50

const RelativePathSchema = z.string().min(1).max(240)
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)

export const CodevalancheWorkspaceSearchRequestSchema = z.object({
  query: z.string().min(1).max(400),
  caseSensitive: z.boolean().prefault(false),
  wholeWord: z.boolean().prefault(false),
  includePatterns: z.array(z.string().min(1).max(240)).max(20).prefault([]),
  excludePatterns: z.array(z.string().min(1).max(240)).max(20).prefault([]),
  maxMatches: z.number().int().min(1).max(CODEVALANCHE_WORKSPACE_SEARCH_MAX_MATCHES)
    .prefault(CODEVALANCHE_WORKSPACE_SEARCH_MAX_MATCHES),
  maxMatchesPerFile: z.number().int().min(1).max(CODEVALANCHE_WORKSPACE_SEARCH_MAX_MATCHES_PER_FILE)
    .prefault(CODEVALANCHE_WORKSPACE_SEARCH_MAX_MATCHES_PER_FILE),
}).strict()

const CodevalancheWorkspaceReplacementSelectionSchema = z.object({
  path: RelativePathSchema,
  preimageSha256: Sha256Schema,
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().positive(),
  byteStart: z.number().int().nonnegative(),
  byteEnd: z.number().int().positive(),
  matchText: z.string().min(1).max(400),
}).strict()

export type CodevalancheWorkspaceReplacementSelection = z.infer<
  typeof CodevalancheWorkspaceReplacementSelectionSchema
>



type CodevalancheWorkspaceSearchMatch = {
  matchId: string
  lineNumber: number
  columnNumber: number
  startOffset: number
  endOffset: number
  byteStart: number
  byteEnd: number
  matchText: string
  linePreview: string
  previewMatchStart: number
  previewMatchEnd: number
}

export type CodevalancheWorkspaceSearchFileGroup = {
  path: string
  contentSha256: string
  sizeBytes: number
  matchCount: number
  matches: CodevalancheWorkspaceSearchMatch[]
  truncated: boolean
}

type CodevalancheWorkspaceSearchSkippedFile = {
  path: string
  reason: CodevalancheWorkspaceInventorySkipReason | "unreadable"
}

export type CodevalancheWorkspaceSearchReport = {
  workspaceId: string
  query: string
  caseSensitive: boolean
  wholeWord: boolean
  includePatterns: string[]
  excludePatterns: string[]
  files: CodevalancheWorkspaceSearchFileGroup[]
  fileCount: number
  matchCount: number
  scannedFileCount: number
  truncated: boolean
  truncationReason: "match_cap" | "file_match_cap" | null
  skippedFiles: CodevalancheWorkspaceSearchSkippedFile[]
  generatedAt: string
}

type CodevalancheWorkspaceReplacementHunk = {
  lineNumber: number
  before: string
  after: string
}

type CodevalancheWorkspaceReplacementFilePlan = {
  path: string
  preimageSha256: string
  postimageSha256: string
  matchCount: number
  previousSizeBytes: number
  nextSizeBytes: number
  byteDelta: number
  hunks: CodevalancheWorkspaceReplacementHunk[]
  hunksTruncated: boolean
}

type CodevalancheWorkspaceReplacementRefusalCode =
  | "open_editor_dirty"
  | "protected_path"
  | "missing_file"
  | "unreadable"
  | "stale_preimage"
  | "match_text_mismatch"
  | "overlapping_selection"

type CodevalancheWorkspaceReplacementRefusal = {
  path: string
  code: CodevalancheWorkspaceReplacementRefusalCode
  reason: string
}

export type CodevalancheWorkspaceReplacementPlan = {
  workspaceId: string
  query: string
  replacement: string
  files: CodevalancheWorkspaceReplacementFilePlan[]
  refusals: CodevalancheWorkspaceReplacementRefusal[]
  fileCount: number
  matchCount: number
  selectedCount: number
  totalByteDelta: number
  planSha256: string
  generatedAt: string
}
