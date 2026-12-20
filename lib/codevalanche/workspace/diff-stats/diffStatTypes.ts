export const CODEVALANCHE_DIFF_STAT_CATEGORIES = [
  "code", "tests", "mocks", "evals", "docs", "config", "generated", "other",
] as const

export type CodevalancheDiffStatCategory = typeof CODEVALANCHE_DIFF_STAT_CATEGORIES[number]

export type CodevalancheDiffStatCounts = Readonly<{ added: number; deleted: number }>

export type CodevalancheDiffStatScope =
  | Readonly<{ kind: "local_repository" | "staged" | "unstaged"; repositoryRoot: string }>
  | Readonly<{ kind: "run"; workspaceId: string; conversationId: string | null; runId: string; cardId: string }>
  | Readonly<{ kind: "pull_request"; repository: string; number: number; baseSha: string; headSha: string }>

export type CodevalancheDiffStatEntry = Readonly<{
  comparison: "staged" | "unstaged" | "run" | "pull_request"
  path: string
  originPath: string | null
  counts: CodevalancheDiffStatCounts | null
  coverage: "complete" | "partial" | "unknown" | "binary"
}>

export type CodevalancheDiffStatsInput = Readonly<{
  identity: string
  scope: CodevalancheDiffStatScope
  sourceStatus: "available" | "unavailable"
  entries: readonly CodevalancheDiffStatEntry[]
  sourceTotals: CodevalancheDiffStatCounts | null
  expectedFileCount: number | null
  untrackedFileCount: number
}>

export type CodevalancheDiffStatsReason =
  | "source_unavailable" | "incomplete_files" | "incomplete_counts" | "totals_mismatch"
  | "invalid_input" | "provider_limit" | "pagination_failed" | "snapshot_changed" | "budget_exceeded"
  | null

export type CodevalancheDiffStatCategorySummary = Readonly<{
  category: CodevalancheDiffStatCategory
  knownTotals: CodevalancheDiffStatCounts
  hasKnownLineCounts: boolean
  fileCount: number
  incompleteFileCount: number
  binaryFileCount: number
}>

type CodevalancheDiffStatsCoverage = Readonly<{
  observedFileCount: number
  expectedFileCount: number | null
  partialFileCount: number
  unknownFileCount: number
  binaryFileCount: number
  untrackedFileCount: number
}>

export type CodevalancheDiffStatsSnapshot = Readonly<{
  schemaVersion: 1
  rulesVersion: 1
  reason: CodevalancheDiffStatsReason
  sourceTotals: CodevalancheDiffStatCounts | null
  knownTotals: CodevalancheDiffStatCounts
  hasKnownLineCounts: boolean
  categories: readonly CodevalancheDiffStatCategorySummary[]
  coverage: CodevalancheDiffStatsCoverage
} & (
  | { state: "complete" | "partial"; identity: string; scope: CodevalancheDiffStatScope }
  | { state: "unavailable"; identity: string | null; scope: CodevalancheDiffStatScope | null }
)>
