import { classifyCodevalancheDiffStatPath } from "./classifyDiffStatPath.ts"
import {
  CODEVALANCHE_DIFF_STAT_CATEGORIES,
  type CodevalancheDiffStatCategory,
  type CodevalancheDiffStatCategorySummary,
  type CodevalancheDiffStatCounts,
  type CodevalancheDiffStatEntry,
  type CodevalancheDiffStatScope,
  type CodevalancheDiffStatsInput,
  type CodevalancheDiffStatsReason,
  type CodevalancheDiffStatsSnapshot,
} from "./diffStatTypes.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isCounts(value: unknown): value is CodevalancheDiffStatCounts {
  return isRecord(value) && isCount(value.added) && isCount(value.deleted)
}

function isIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function isScope(value: unknown): value is CodevalancheDiffStatScope {
  if (!isRecord(value)) return false
  if (value.kind === "local_repository" || value.kind === "staged" || value.kind === "unstaged") {
    return isIdentity(value.repositoryRoot)
  }
  if (value.kind === "run") {
    return isIdentity(value.workspaceId) && (value.conversationId === null || isIdentity(value.conversationId))
      && isIdentity(value.runId) && isIdentity(value.cardId)
  }
  return value.kind === "pull_request" && isIdentity(value.repository) && isCount(value.number) && value.number > 0
    && isIdentity(value.baseSha) && isIdentity(value.headSha)
}

function isGitPath(value: unknown): value is string {
  return isIdentity(value) && !value.includes("\0") && !value.startsWith("/") && !/^[a-z]:\//iu.test(value)
    && value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..")
}

function isEntry(value: unknown, scope: CodevalancheDiffStatScope): value is CodevalancheDiffStatEntry {
  if (!isRecord(value) || !isGitPath(value.path) || (value.originPath !== null && !isGitPath(value.originPath))) return false
  const comparisonMatches = scope.kind === "local_repository"
    ? value.comparison === "staged" || value.comparison === "unstaged"
    : value.comparison === scope.kind
  if (!comparisonMatches) return false
  if (value.coverage === "complete") return isCounts(value.counts)
  if (value.coverage === "partial") return value.counts === null || isCounts(value.counts)
  return (value.coverage === "unknown" || value.coverage === "binary") && value.counts === null
}

function unavailable(input: CodevalancheDiffStatsInput, reason: "invalid_input" | "source_unavailable"): CodevalancheDiffStatsSnapshot {
  return {
    schemaVersion: 1, rulesVersion: 1,
    // Unavailable data retains valid context, never an invented or unvalidated repository identity.
    identity: isIdentity(input?.identity) ? input.identity : null,
    scope: isScope(input?.scope) ? input.scope : null, state: "unavailable", reason,
    sourceTotals: isCounts(input?.sourceTotals) ? { ...input.sourceTotals } : null,
    knownTotals: { added: 0, deleted: 0 }, hasKnownLineCounts: false, categories: [],
    coverage: {
      observedFileCount: 0, expectedFileCount: isCount(input?.expectedFileCount) ? input.expectedFileCount : null,
      partialFileCount: 0, unknownFileCount: 0, binaryFileCount: 0,
      untrackedFileCount: isCount(input?.untrackedFileCount) ? input.untrackedFileCount : 0,
    },
  }
}

type CategoryAccumulator = {
  added: number
  deleted: number
  hasKnownLineCounts: boolean
  paths: Set<string>
  incompletePaths: Set<string>
  binaryPaths: Set<string>
}

/** Pure projection: no path normalization, I/O, or arithmetic remainder category. */
export function buildCodevalancheDiffStatsSnapshot(input: CodevalancheDiffStatsInput): CodevalancheDiffStatsSnapshot {
  if (!isRecord(input) || !isIdentity(input.identity) || !isScope(input.scope)
    || (input.sourceStatus !== "available" && input.sourceStatus !== "unavailable")
    || !Array.isArray(input.entries) || (input.sourceTotals !== null && !isCounts(input.sourceTotals))
    || (input.expectedFileCount !== null && !isCount(input.expectedFileCount)) || !isCount(input.untrackedFileCount)) {
    return unavailable(input, "invalid_input")
  }
  if (input.sourceStatus === "unavailable") return unavailable(input, "source_unavailable")

  const comparisons = new Map<string, Set<string>>()
  const observedPaths = new Set<string>()
  const partialPaths = new Set<string>()
  const unknownPaths = new Set<string>()
  const binaryPaths = new Set<string>()
  const categories = new Map<CodevalancheDiffStatCategory, CategoryAccumulator>()
  let added = 0
  let deleted = 0
  let hasKnownLineCounts = false

  for (const entry of input.entries) {
    if (!isEntry(entry, input.scope)) return unavailable(input, "invalid_input")
    const comparisonPaths = comparisons.get(entry.comparison) ?? new Set<string>()
    if (comparisonPaths.has(entry.path)) return unavailable(input, "invalid_input")
    comparisonPaths.add(entry.path)
    comparisons.set(entry.comparison, comparisonPaths)
    observedPaths.add(entry.path)

    const category = classifyCodevalancheDiffStatPath(entry.path)
    const accumulator = categories.get(category) ?? {
      added: 0, deleted: 0, hasKnownLineCounts: false,
      paths: new Set<string>(), incompletePaths: new Set<string>(), binaryPaths: new Set<string>(),
    }
    accumulator.paths.add(entry.path)
    categories.set(category, accumulator)
    if (entry.coverage === "partial") partialPaths.add(entry.path)
    if (entry.coverage === "unknown") unknownPaths.add(entry.path)
    if (entry.coverage === "partial" || entry.coverage === "unknown") accumulator.incompletePaths.add(entry.path)
    if (entry.coverage === "binary") {
      binaryPaths.add(entry.path)
      accumulator.binaryPaths.add(entry.path)
    }
    if (entry.counts !== null) {
      added += entry.counts.added
      deleted += entry.counts.deleted
      accumulator.added += entry.counts.added
      accumulator.deleted += entry.counts.deleted
      if (!isCount(added) || !isCount(deleted) || !isCount(accumulator.added) || !isCount(accumulator.deleted)) {
        return unavailable(input, "invalid_input")
      }
      hasKnownLineCounts = true
      accumulator.hasKnownLineCounts = true
    }
  }
  if (input.expectedFileCount !== null && observedPaths.size > input.expectedFileCount) return unavailable(input, "invalid_input")

  let reason: CodevalancheDiffStatsReason = null
  if (input.expectedFileCount !== null && observedPaths.size < input.expectedFileCount) reason = "incomplete_files"
  else if (partialPaths.size > 0 || unknownPaths.size > 0) reason = "incomplete_counts"
  else if (input.sourceTotals !== null && (input.sourceTotals.added !== added || input.sourceTotals.deleted !== deleted)) reason = "totals_mismatch"

  const summaries: CodevalancheDiffStatCategorySummary[] = []
  for (const category of CODEVALANCHE_DIFF_STAT_CATEGORIES) {
    const accumulator = categories.get(category)
    if (!accumulator) continue
    summaries.push({
      category, knownTotals: { added: accumulator.added, deleted: accumulator.deleted },
      hasKnownLineCounts: accumulator.hasKnownLineCounts, fileCount: accumulator.paths.size,
      incompleteFileCount: accumulator.incompletePaths.size, binaryFileCount: accumulator.binaryPaths.size,
    })
  }
  return {
    schemaVersion: 1, rulesVersion: 1, identity: input.identity, scope: input.scope,
    state: reason === null ? "complete" : "partial", reason,
    sourceTotals: input.sourceTotals === null ? null : { ...input.sourceTotals }, knownTotals: { added, deleted },
    hasKnownLineCounts: hasKnownLineCounts || (observedPaths.size === 0 && reason === null),
    categories: summaries,
    coverage: {
      observedFileCount: observedPaths.size, expectedFileCount: input.expectedFileCount,
      partialFileCount: partialPaths.size, unknownFileCount: unknownPaths.size,
      binaryFileCount: binaryPaths.size, untrackedFileCount: input.untrackedFileCount,
    },
  }
}
