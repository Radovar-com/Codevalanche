import { parseWorkspaceSearchPatternList } from "../../../lib/codevalanche/workspace/workspaceSearchPatternList.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { formatCodevalancheBytes as formatSharedBytes } from "../../../lib/localization/codevalancheDisplayFormat.ts"
// Pure model for the Studio workspace Search & Replace surface.
//
// Everything here is a value transformation over the server's typed reports —
// no fetching, no React, no server imports beyond erased types. Selection
// identity is (path, startOffset), never a line number: a line number stops
// addressing the same text the moment anything above it changes.

import type {
  CodevalancheWorkspaceReplacementPlan,
  CodevalancheWorkspaceReplacementSelection,
  CodevalancheWorkspaceSearchFileGroup,
  CodevalancheWorkspaceSearchReport,
} from "@/lib/codevalanche/workspace/workspaceSearchReplaceContract.ts"

type CodevalancheStudioSearchReplaceStatus =
  | "idle"
  | "searching"
  | "results"
  | "planning"
  | "preview"
  | "applying"
  | "applied"
  | "undoing"

type CodevalancheStudioSearchReplaceApplied = {
  /** The engine kept an undo point but could not verify the whole replacement. */
  unverified?: boolean
  runId: string
  undoSnapshotId: string
  changedPaths: string[]
  fileCount: number
  matchCount: number
}

export type CodevalancheStudioSearchReplaceState = {
  query: string
  replacement: string
  caseSensitive: boolean
  wholeWord: boolean
  includePatterns: string
  excludePatterns: string
  report: CodevalancheWorkspaceSearchReport | null
  /** Match ids the user turned off. Everything found is selected by default. */
  deselectedMatchIds: string[]
  /** Whole files the user turned off. */
  deselectedPaths: string[]
  plan: CodevalancheWorkspaceReplacementPlan | null
  applied: CodevalancheStudioSearchReplaceApplied | null
  undoDivergedPaths: string[]
  /** The exact files the undo warning was given for; only they may be overwritten. */
  undoReviewedState: string | null
  status: CodevalancheStudioSearchReplaceStatus
  error: string | null
  notice: string | null
}

export type CodevalancheStudioSearchReplaceAction =
  | { type: "setQuery"; value: string }
  | { type: "setReplacement"; value: string }
  | { type: "setCaseSensitive"; value: boolean }
  | { type: "setWholeWord"; value: boolean }
  | { type: "setIncludePatterns"; value: string }
  | { type: "setExcludePatterns"; value: string }
  | { type: "searchStarted" }
  | { type: "searchSucceeded"; report: CodevalancheWorkspaceSearchReport }
  | { type: "toggleMatch"; matchId: string }
  | { type: "toggleFile"; path: string }
  | { type: "planStarted" }
  | { type: "planSucceeded"; plan: CodevalancheWorkspaceReplacementPlan }
  | { type: "closePreview" }
  | { type: "planOutdated" }
  | { type: "applyStarted" }
  | { type: "applySucceeded"; applied: CodevalancheStudioSearchReplaceApplied; sourceReport?: CodevalancheWorkspaceSearchReport | null }
  | { type: "undoStarted" }
  | { type: "undoSucceeded"; restoredPaths: string[] }
  | { type: "undoRefusedAsStale"; confirmed: boolean; divergedPaths: string[]; reviewedState: string | null }
  | { type: "failed"; error: string }
  | { type: "reset" }

export function createInitialCodevalancheStudioSearchReplaceState(): CodevalancheStudioSearchReplaceState {
  return {
    query: "",
    replacement: "",
    caseSensitive: false,
    wholeWord: false,
    includePatterns: "",
    excludePatterns: "",
    report: null,
    deselectedMatchIds: [],
    deselectedPaths: [],
    plan: null,
    applied: null,
    undoDivergedPaths: [], undoReviewedState: null,
    status: "idle",
    error: null,
    notice: null,
  }
}

export function codevalancheStudioSearchReplaceReducer(
  state: CodevalancheStudioSearchReplaceState,
  action: CodevalancheStudioSearchReplaceAction,
): CodevalancheStudioSearchReplaceState {
  switch (action.type) {
    case "setQuery":
      return { ...invalidateResults(state), query: action.value }
    case "setReplacement":
      // The replacement text is part of the reviewed plan, so changing it
      // retires the preview but keeps the search results.
      return { ...retirePlan(state), replacement: action.value }
    case "setCaseSensitive":
      return { ...invalidateResults(state), caseSensitive: action.value }
    case "setWholeWord":
      return { ...invalidateResults(state), wholeWord: action.value }
    case "setIncludePatterns":
      return { ...invalidateResults(state), includePatterns: action.value }
    case "setExcludePatterns":
      return { ...invalidateResults(state), excludePatterns: action.value }
    case "searchStarted":
      return { ...state, status: "searching", error: null, notice: null, plan: null }
    case "searchSucceeded":
      return {
        ...state,
        status: "results",
        report: action.report,
        deselectedMatchIds: [],
        deselectedPaths: [],
        plan: null,
        // A search reads files. It does not consume the last undo receipt.
        undoDivergedPaths: [], undoReviewedState: null,
        error: null,
        notice: null,
      }
    case "toggleMatch":
      return {
        ...retirePlan(state),
        deselectedMatchIds: toggleMember(state.deselectedMatchIds, action.matchId),
      }
    case "toggleFile":
      return {
        ...retirePlan(state),
        deselectedPaths: toggleMember(state.deselectedPaths, action.path),
      }
    case "planStarted":
      return { ...state, status: "planning", error: null, notice: null }
    case "planSucceeded":
      return { ...state, status: "preview", plan: action.plan, error: null }
    case "closePreview":
      return { ...state, status: state.report ? "results" : "idle", plan: null }
    case "planOutdated":
      // The files a replacement may touch changed under the preview. One that
      // is already being applied is the engine's to finish or refuse.
      return state.status === "planning" || state.status === "preview" ? retirePlan(state) : state
    case "applyStarted":
      return { ...state, status: "applying", error: null, notice: null }
    case "applySucceeded":
      if (action.sourceReport !== undefined && action.sourceReport !== state.report) {
        return { ...state, applied: action.applied, undoDivergedPaths: [], undoReviewedState: null, notice: describeApplied(action.applied) }
      }
      return {
        ...state,
        status: "applied",
        plan: null,
        applied: action.applied,
        undoDivergedPaths: [], undoReviewedState: null,
        report: null,
        deselectedMatchIds: [],
        deselectedPaths: [],
        error: null,
        notice: describeApplied(action.applied),
      }
    case "undoStarted":
      return { ...state, status: "undoing", error: null, plan: null, undoDivergedPaths: [], undoReviewedState: null }
    case "undoSucceeded":
      return {
        ...state,
        status: "idle",
        // The restored files no longer match what a later search found.
        report: null,
        deselectedMatchIds: [],
        deselectedPaths: [],
        applied: null,
        undoDivergedPaths: [], undoReviewedState: null,
        error: null,
        notice: studioT("studio.search.undoRestored", { files: countLabel(action.restoredPaths.length, "file") }),
      }
    case "undoRefusedAsStale":
      return {
        ...state,
        status: "applied",
        undoDivergedPaths: action.divergedPaths,
        undoReviewedState: action.reviewedState,
        // Refused again after a confirmation: the files moved while the warning was on screen.
        error: action.confirmed ? studioT("studio.snapshot.filesChanged") : null,
      }
    case "failed":
      return { ...state, status: state.report ? "results" : "idle", error: action.error }
    case "reset":
      return createInitialCodevalancheStudioSearchReplaceState()
    default:
      return state
  }
}

function invalidateResults(
  state: CodevalancheStudioSearchReplaceState,
): CodevalancheStudioSearchReplaceState {
  // Changing what is searched retires the previous results rather than leaving
  // a result list that no longer answers the query on screen.
  if (!state.report && !state.plan && state.status !== "searching") return state
  return {
    ...state,
    report: null,
    plan: null,
    deselectedMatchIds: [],
    deselectedPaths: [],
    status: "idle",
  }
}

function retirePlan(state: CodevalancheStudioSearchReplaceState): CodevalancheStudioSearchReplaceState {
  if (!state.plan && state.status !== "preview" && state.status !== "planning") return state
  return { ...state, plan: null, status: state.report ? "results" : "idle" }
}

function toggleMember(values: string[], value: string) {
  return values.includes(value)
    ? values.filter((entry) => entry !== value)
    : [...values, value]
}

export function isCodevalancheStudioSearchReplaceFileSelected(
  state: CodevalancheStudioSearchReplaceState,
  path: string,
) {
  return !state.deselectedPaths.includes(path)
}

export function isCodevalancheStudioSearchReplaceMatchSelected(
  state: CodevalancheStudioSearchReplaceState,
  path: string,
  matchId: string,
) {
  return isCodevalancheStudioSearchReplaceFileSelected(state, path) &&
    !state.deselectedMatchIds.includes(matchId)
}

/**
 * Counts exactly what would be sent, dirty exclusions included, so the number
 * on screen can never claim more than the replacement will actually touch.
 */
export function countCodevalancheStudioSearchReplaceSelectedMatches(input: {
  state: CodevalancheStudioSearchReplaceState
  dirtyPaths: string[]
}) {
  return buildCodevalancheStudioSearchReplaceSelections(input).length
}

/**
 * Every selection carries the file's preimage hash and the match's exact
 * offsets, so the server can refuse anything that moved since the search.
 * Paths with an unsaved editor buffer are dropped here as well as refused
 * server-side — the surface must never even ask to overwrite them.
 */
export function buildCodevalancheStudioSearchReplaceSelections(input: {
  state: CodevalancheStudioSearchReplaceState
  dirtyPaths: string[]
}): CodevalancheWorkspaceReplacementSelection[] {
  const report = input.state.report
  if (!report) return []
  const dirty = new Set(input.dirtyPaths)
  return report.files.flatMap((file) => {
    if (dirty.has(file.path)) return []
    return file.matches
      .filter((match) =>
        isCodevalancheStudioSearchReplaceMatchSelected(input.state, file.path, match.matchId)
      )
      .map((match) => ({
        path: file.path,
        preimageSha256: file.contentSha256,
        startOffset: match.startOffset,
        endOffset: match.endOffset,
        byteStart: match.byteStart,
        byteEnd: match.byteEnd,
        matchText: match.matchText,
      }))
  })
}

export function parseCodevalancheStudioSearchReplacePatterns(value: string) {
  return parseWorkspaceSearchPatternList(value)
}

export function summarizeCodevalancheStudioSearchReport(report: CodevalancheWorkspaceSearchReport) {
  if (report.matchCount === 0) {
    return studioT("studio.search.noMatches", { query: report.query })
  }
  return studioT("studio.search.summary", { matches: countLabel(report.matchCount, "match", "matches"), files: countLabel(report.fileCount, "file") })
}

export function describeCodevalancheStudioSearchTruncation(report: CodevalancheWorkspaceSearchReport) {
  if (!report.truncated) return null
  return report.truncationReason === "file_match_cap"
    ? studioT("studio.search.truncatedPerFile")
    : studioT("studio.search.truncatedTotal")
}

export function describeCodevalancheStudioSearchExclusions(report: CodevalancheWorkspaceSearchReport) {
  if (report.skippedFiles.length === 0) return null
  const counts = new Map<string, number>()
  for (const file of report.skippedFiles) {
    counts.set(file.reason, (counts.get(file.reason) ?? 0) + 1)
  }
  const parts = [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, count]) => describeSkipReason(reason, count))
  return studioT("studio.search.notSearched", { parts: parts.join(", ") })
}

function describeSkipReason(reason: string, count: number) {
  switch (reason) {
    case "binary":
      return studioT("studio.search.skipped.binary", { count })
    case "size_cap":
      return studioT("studio.search.skipped.tooLarge", { count })
    case "depth_cap":
      return studioT("studio.search.skipped.tooDeep", { count })
    case "total_cap":
      return studioT("studio.search.skipped.overBudget", { count })
    default:
      return studioT("studio.search.skipped.other")
  }
}

export function summarizeCodevalancheStudioReplacementPlan(plan: CodevalancheWorkspaceReplacementPlan) {
  if (plan.fileCount === 0) {
    return studioT("studio.search.nothingToReplace")
  }
  return studioT("studio.search.planSummary", { matches: countLabel(plan.matchCount, "match", "matches"), files: countLabel(plan.fileCount, "file") })
}

export function formatCodevalancheStudioByteDelta(byteDelta: number) {
  if (byteDelta === 0) return studioT("studio.bytes.noNetChange")
  const magnitude = Math.abs(byteDelta)
  return `${byteDelta > 0 ? "+" : "-"}${formatSharedBytes(magnitude, { fixedUnit: "byte", longUnits: true })}`
}

export function describeCodevalancheStudioSearchFileGroup(file: CodevalancheWorkspaceSearchFileGroup) {
  const matches = countLabel(file.matchCount, "match", "matches")
  return file.truncated ? studioT("studio.search.shown", { matches }) : matches
}

function describeApplied(applied: CodevalancheStudioSearchReplaceApplied) {
  if (applied.unverified) return null
  return studioT("studio.search.replaced", { matches: countLabel(applied.matchCount, "match", "matches"), files: countLabel(applied.fileCount, "file") })
}

/**
 * Live register #84: files and matches are counted in the person's language
 * (Studio plural keys); any other unit keeps the English it was given.
 */
export function countLabel(count: number, singular: string, plural = `${singular}s`) {
  if (singular === "file") return studioT("studio.count.files", { count })
  if (singular === "match") return studioT("studio.search.matchCount", { count })
  return `${count} ${count === 1 ? singular : plural}`
}

/**
 * Character range of a 1-based line inside the editor buffer, used to put the
 * caret on the line a search result names. A line past the end collapses to
 * the end of the buffer instead of throwing.
 */
export function resolveCodevalancheStudioEditorLineRange(content: string, lineNumber: number) {
  const target = Math.max(1, lineNumber)
  let start = 0
  for (let line = 1; line < target; line += 1) {
    const next = content.indexOf("\n", start)
    if (next < 0) return { start: content.length, end: content.length }
    start = next + 1
  }
  const newline = content.indexOf("\n", start)
  const end = newline < 0 ? content.length : newline
  return { start, end: end > start && content[end - 1] === "\r" ? end - 1 : end }
}
