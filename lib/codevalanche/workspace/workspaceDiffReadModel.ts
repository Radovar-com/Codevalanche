import { createHash } from "node:crypto"

import { codevalancheDiffWhitespaceKey } from "../../desktop/git/index.ts"
import { countContentLines } from "./workspaceFileChanges.ts"
import type {
  CodevalancheWorkspaceFileDiff,
  CodevalancheWorkspaceFileDiffHunk,
  CodevalancheWorkspaceFileDiffLine,
} from "./workspaceSchemas.ts"

const MAX_DIFF_LINE_COUNT = 1000
const MAX_PREVIEW_LINES = 120
// The hunk ceiling covers every diff the LCS window admits
// (before + after <= MAX_DIFF_LINE_COUNT), so in-window hunks are always
// complete; the Studio renderer windows the DOM instead of truncating truth.
// The flat legacy previewLines stay at their historical bound.
const MAX_HUNK_LINES = 1024
const MAX_HUNKS = 64
const CONTEXT_LINES = 3

type PositionedDiffLine = CodevalancheWorkspaceFileDiffLine & {
  oldLine: number | null
  newLine: number | null
  oldCursorBefore: number
  newCursorBefore: number
}

export type CodevalancheWorkspaceDiffReadModel = Omit<
  CodevalancheWorkspaceFileDiff,
  "path" | "beforeSha256" | "afterSha256" | "diffSha256" | "hunks"
> & {
  beforeSha256: string | null
  afterSha256: string | null
  diffSha256: string
  hunks: CodevalancheWorkspaceFileDiffHunk[]
}

/**
 * THE DIFF ENGINE, not a renderer.
 *
 * `ignoreWhitespace` changes how lines are COMPARED here, so a whitespace-only
 * change never becomes an add/remove pair and never enters a hunk. A renderer
 * filter would have been the wrong place: `previewLines`, `hunks` and every
 * count derived from them would still describe changes the user was told were
 * hidden.
 *
 * It is opt-in, and `workspaceSelectiveHunkApply.ts` never passes it. That
 * matters: selective apply MATERIALIZES bytes from these hunks, and a hunk set
 * built while ignoring whitespace does not describe the file on disk. The
 * `diffSha256` carries the mode too (below), so a hunk id minted under
 * ignore-whitespace cannot be validated against an ordinary diff — the apply
 * path fails closed instead of writing the wrong bytes.
 */
export function buildCodevalancheWorkspaceDiffReadModel(input: {
  path: string
  beforeContent: string | null
  afterContent: string | null
  /** Compare lines by their whitespace-insensitive key. Defaults to false. */
  ignoreWhitespace?: boolean
}): CodevalancheWorkspaceDiffReadModel {
  const ignoreWhitespace = input.ignoreWhitespace === true
  const status = resolveStatus(input.beforeContent, input.afterContent)
  const beforeLineCount = countContentLines(input.beforeContent)
  const afterLineCount = countContentLines(input.afterContent)
  const beforeSha256 = hashContent(input.beforeContent)
  const afterSha256 = hashContent(input.afterContent)
  const diffSha256 = hashParts([
    "codevalanche.file_diff.v1",
    input.path,
    status,
    beforeSha256 ?? "absent",
    afterSha256 ?? "absent",
    // Appended ONLY in the new mode, so every ordinary diff keeps the exact
    // digest it had before this option existed. Two hunk decompositions of the
    // same bytes must not share a digest — that is precisely how a hunk id from
    // one could be validated against the other.
    ...(ignoreWhitespace ? ["ignore_whitespace"] : []),
  ])

  if (status === "unchanged") {
    return {
      status,
      beforeLineCount,
      afterLineCount,
      lineDelta: 0,
      previewLines: [],
      beforeSha256,
      afterSha256,
      diffSha256,
      hunks: [],
    }
  }

  if (status === "added") {
    const logicalLines = splitDiffLines(input.afterContent || "")
    const previewLines = logicalLines.slice(0, MAX_PREVIEW_LINES).map((value) => ({ type: "add" as const, value }))
    const hunkLines = logicalLines.slice(0, MAX_HUNK_LINES).map((value) => ({ type: "add" as const, value }))
    return {
      status,
      beforeLineCount,
      afterLineCount,
      lineDelta: afterLineCount,
      previewLines,
      beforeSha256,
      afterSha256,
      diffSha256,
      hunks: [buildWholeFileHunk({
        path: input.path,
        kind: "add",
        content: input.afterContent || "",
        previewLines: hunkLines,
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: afterLineCount,
        truncated: logicalLines.length > MAX_HUNK_LINES,
      })],
    }
  }

  if (status === "removed") {
    const logicalLines = splitDiffLines(input.beforeContent || "")
    const previewLines = logicalLines.slice(0, MAX_PREVIEW_LINES).map((value) => ({ type: "remove" as const, value }))
    const hunkLines = logicalLines.slice(0, MAX_HUNK_LINES).map((value) => ({ type: "remove" as const, value }))
    return {
      status,
      beforeLineCount,
      afterLineCount,
      lineDelta: -beforeLineCount,
      previewLines,
      beforeSha256,
      afterSha256,
      diffSha256,
      hunks: [buildWholeFileHunk({
        path: input.path,
        kind: "remove",
        content: input.beforeContent || "",
        previewLines: hunkLines,
        oldStart: 1,
        oldCount: beforeLineCount,
        newStart: 0,
        newCount: 0,
        truncated: logicalLines.length > MAX_HUNK_LINES,
      })],
    }
  }

  const beforeLines = splitDiffLines(input.beforeContent || "")
  const afterLines = splitDiffLines(input.afterContent || "")
  // The one comparison key for this whole diff. Every equality below goes
  // through it, so the trimming window, the LCS table and the walk cannot
  // disagree about which lines count as the same.
  const lineKey = ignoreWhitespace ? codevalancheDiffWhitespaceKey : identityLineKey
  const beforeKeys = ignoreWhitespace ? beforeLines.map(lineKey) : beforeLines
  const afterKeys = ignoreWhitespace ? afterLines.map(lineKey) : afterLines

  // Exact-equal prefix/suffix trimming keeps the O(n*m) LCS window on the
  // changed middle, so a 10k-line file with a small edit still projects
  // complete hunks. CONTEXT_LINES of the equal region stay inside the window
  // so hunks carry real context rows; byte truth is unaffected because the
  // materializer copies untouched bytes from the baseline records and its
  // all-accepted/all-rejected self-check remains the representation oracle.
  const maxPrefix = Math.min(beforeKeys.length, afterKeys.length)
  let prefixCount = 0
  while (prefixCount < maxPrefix && beforeKeys[prefixCount] === afterKeys[prefixCount]) {
    prefixCount += 1
  }
  const maxSuffix = Math.min(beforeKeys.length, afterKeys.length) - prefixCount
  let suffixCount = 0
  while (
    suffixCount < maxSuffix &&
    beforeKeys[beforeKeys.length - 1 - suffixCount] === afterKeys[afterKeys.length - 1 - suffixCount]
  ) {
    suffixCount += 1
  }
  const keptPrefix = Math.max(0, prefixCount - CONTEXT_LINES)
  const keptSuffix = Math.max(0, suffixCount - CONTEXT_LINES)
  const beforeMiddle = beforeLines.slice(keptPrefix, beforeLines.length - keptSuffix)
  const afterMiddle = afterLines.slice(keptPrefix, afterLines.length - keptSuffix)

  if (beforeMiddle.length + afterMiddle.length > MAX_DIFF_LINE_COUNT) {
    const previewLines = buildCompressedLinePreview(beforeLines, afterLines)
    return {
      status,
      beforeLineCount,
      afterLineCount,
      lineDelta: afterLineCount - beforeLineCount,
      previewLines,
      beforeSha256,
      afterSha256,
      diffSha256,
      hunks: [{
        id: buildHunkId(input.path, hashParts([beforeSha256 || "", afterSha256 || ""]), 0),
        header: `@@ -1,${beforeLineCount} +1,${afterLineCount} @@`,
        oldStart: beforeLineCount > 0 ? 1 : 0,
        oldCount: beforeLineCount,
        newStart: afterLineCount > 0 ? 1 : 0,
        newCount: afterLineCount,
        lines: previewLines,
        truncated: true,
      }],
    }
  }

  const fullDiff = buildLcsLineDiff(beforeMiddle, afterMiddle, keptPrefix, lineKey)
  return {
    status,
    beforeLineCount,
    afterLineCount,
    lineDelta: afterLineCount - beforeLineCount,
    previewLines: trimContextBlocks(fullDiff.map(stripPosition)).slice(0, MAX_PREVIEW_LINES),
    beforeSha256,
    afterSha256,
    diffSha256,
    hunks: buildHunks(input.path, fullDiff),
  }
}

function resolveStatus(beforeContent: string | null, afterContent: string | null): CodevalancheWorkspaceFileDiff["status"] {
  if (beforeContent === afterContent) return "unchanged"
  if (beforeContent === null) return "added"
  if (afterContent === null) return "removed"
  return "modified"
}

function identityLineKey(line: string): string {
  return line
}

function buildLcsLineDiff(
  beforeLines: string[],
  afterLines: string[],
  lineOffset = 0,
  lineKey: (line: string) => string = identityLineKey,
): PositionedDiffLine[] {
  // Keys are computed once per line. Recomputing them inside the O(n*m) table
  // fill would make an ignore-whitespace diff of a large file measurably slower
  // than the ordinary one for no behavioural gain.
  const beforeKeys = beforeLines.map(lineKey)
  const afterKeys = afterLines.map(lineKey)
  const table = Array.from({ length: beforeLines.length + 1 }, () => new Uint16Array(afterLines.length + 1))
  for (let oldIndex = beforeLines.length - 1; oldIndex >= 0; oldIndex -= 1) {
    for (let newIndex = afterLines.length - 1; newIndex >= 0; newIndex -= 1) {
      table[oldIndex]![newIndex] = beforeKeys[oldIndex] === afterKeys[newIndex]
        ? table[oldIndex + 1]![newIndex + 1]! + 1
        : Math.max(table[oldIndex + 1]![newIndex]!, table[oldIndex]![newIndex + 1]!)
    }
  }

  const raw: CodevalancheWorkspaceFileDiffLine[] = []
  let oldIndex = 0
  let newIndex = 0
  while (oldIndex < beforeLines.length && newIndex < afterLines.length) {
    if (beforeKeys[oldIndex] === afterKeys[newIndex]) {
      // The AFTER text, deliberately. When the keys match but the bytes do not,
      // the difference is the whitespace the user asked to ignore, and the
      // current content of the file is the honest thing to put on screen. With
      // the identity key the two are the same string, so ordinary diffs are
      // byte-for-byte unchanged by this line.
      raw.push({ type: "context", value: afterLines[newIndex]! })
      oldIndex += 1
      newIndex += 1
    } else if (table[oldIndex + 1]![newIndex]! >= table[oldIndex]![newIndex + 1]!) {
      raw.push({ type: "remove", value: beforeLines[oldIndex]! })
      oldIndex += 1
    } else {
      raw.push({ type: "add", value: afterLines[newIndex]! })
      newIndex += 1
    }
  }
  while (oldIndex < beforeLines.length) raw.push({ type: "remove", value: beforeLines[oldIndex++]! })
  while (newIndex < afterLines.length) raw.push({ type: "add", value: afterLines[newIndex++]! })

  let oldLine = lineOffset + 1
  let newLine = lineOffset + 1
  return raw.map((line) => {
    const positioned: PositionedDiffLine = {
      ...line,
      oldLine: line.type === "add" ? null : oldLine,
      newLine: line.type === "remove" ? null : newLine,
      oldCursorBefore: oldLine,
      newCursorBefore: newLine,
    }
    if (line.type !== "add") oldLine += 1
    if (line.type !== "remove") newLine += 1
    return positioned
  })
}

function buildHunks(path: string, lines: PositionedDiffLine[]): CodevalancheWorkspaceFileDiffHunk[] {
  const changeIndexes = lines.flatMap((line, index) => line.type === "context" ? [] : [index])
  if (changeIndexes.length === 0) return []

  const ranges: Array<{ start: number; end: number }> = []
  for (const index of changeIndexes) {
    const candidate = {
      start: Math.max(0, index - CONTEXT_LINES),
      end: Math.min(lines.length, index + CONTEXT_LINES + 1),
    }
    const previous = ranges.at(-1)
    if (previous && candidate.start <= previous.end) {
      previous.end = Math.max(previous.end, candidate.end)
    } else {
      ranges.push(candidate)
    }
  }

  const occurrenceByCore = new Map<string, number>()
  const hunks: CodevalancheWorkspaceFileDiffHunk[] = []
  let remainingLines = MAX_HUNK_LINES
  for (let rangeIndex = 0; rangeIndex < ranges.length && hunks.length < MAX_HUNKS && remainingLines > 0; rangeIndex += 1) {
    const range = ranges[rangeIndex]!
    const completeLines = lines.slice(range.start, range.end)
    const displayedLines = completeLines.slice(0, remainingLines)
    const oldCount = completeLines.filter((line) => line.type !== "add").length
    const newCount = completeLines.filter((line) => line.type !== "remove").length
    const oldStart = oldCount > 0
      ? (completeLines.find((line) => line.oldLine !== null)?.oldLine ?? completeLines[0]?.oldCursorBefore ?? 0)
      : (completeLines[0]?.oldCursorBefore ?? 0) - 1
    const newStart = newCount > 0
      ? (completeLines.find((line) => line.newLine !== null)?.newLine ?? completeLines[0]?.newCursorBefore ?? 0)
      : (completeLines[0]?.newCursorBefore ?? 0) - 1
    const coreDigest = hashParts(completeLines
      .filter((line) => line.type !== "context")
      .flatMap((line) => [line.type, line.value]))
    const occurrence = occurrenceByCore.get(coreDigest) ?? 0
    occurrenceByCore.set(coreDigest, occurrence + 1)
    const truncated = displayedLines.length < completeLines.length || rangeIndex < ranges.length - 1 && hunks.length === MAX_HUNKS - 1
    hunks.push({
      id: buildHunkId(path, coreDigest, occurrence),
      header: `@@ -${Math.max(0, oldStart)},${oldCount} +${Math.max(0, newStart)},${newCount} @@`,
      oldStart: Math.max(0, oldStart),
      oldCount,
      newStart: Math.max(0, newStart),
      newCount,
      lines: displayedLines.map(stripPosition),
      truncated,
    })
    remainingLines -= displayedLines.length
  }
  if (ranges.length > hunks.length && hunks.length > 0) hunks[hunks.length - 1]!.truncated = true
  return hunks
}

function buildWholeFileHunk(input: {
  path: string
  kind: "add" | "remove"
  content: string
  previewLines: CodevalancheWorkspaceFileDiffLine[]
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  truncated: boolean
}): CodevalancheWorkspaceFileDiffHunk {
  const logicalContentDigest = hashParts(splitDiffLines(input.content))
  return {
    id: buildHunkId(input.path, hashParts([input.kind, logicalContentDigest]), 0),
    header: `@@ -${input.oldStart},${input.oldCount} +${input.newStart},${input.newCount} @@`,
    oldStart: input.oldStart,
    oldCount: input.oldCount,
    newStart: input.newStart,
    newCount: input.newCount,
    lines: input.previewLines,
    truncated: input.truncated,
  }
}

function buildCompressedLinePreview(beforeLines: string[], afterLines: string[]): CodevalancheWorkspaceFileDiffLine[] {
  return [
    ...beforeLines.slice(0, 20).map((value) => ({ type: "remove" as const, value })),
    { type: "context" as const, value: "... diff preview truncated ..." },
    ...afterLines.slice(0, 20).map((value) => ({ type: "add" as const, value })),
  ]
}

function trimContextBlocks(lines: CodevalancheWorkspaceFileDiffLine[]): CodevalancheWorkspaceFileDiffLine[] {
  const result: CodevalancheWorkspaceFileDiffLine[] = []
  let index = 0
  while (index < lines.length) {
    const current = lines[index]
    if (!current) break
    if (current.type !== "context") {
      result.push(current)
      index += 1
      continue
    }
    let end = index
    while (end < lines.length && lines[end]?.type === "context") end += 1
    const block = lines.slice(index, end)
    if (index === 0 || end === lines.length) {
      result.push(...block.slice(-CONTEXT_LINES))
    } else if (block.length <= CONTEXT_LINES * 2) {
      result.push(...block)
    } else {
      result.push(...block.slice(0, CONTEXT_LINES))
      result.push({ type: "context", value: "..." })
      result.push(...block.slice(-CONTEXT_LINES))
    }
    index = end
  }
  return result
}

function stripPosition(line: PositionedDiffLine): CodevalancheWorkspaceFileDiffLine {
  return { type: line.type, value: line.value }
}

function splitDiffLines(content: string): string[] {
  return content.split(/\r?\n/)
}

function hashContent(content: string | null): string | null {
  return content === null ? null : createHash("sha256").update(content, "utf8").digest("hex")
}

function hashParts(parts: readonly string[]): string {
  const hash = createHash("sha256")
  for (const part of parts) {
    const bytes = Buffer.from(part, "utf8")
    hash.update(String(bytes.length))
    hash.update(":")
    hash.update(bytes)
    hash.update(";")
  }
  return hash.digest("hex")
}

function buildHunkId(path: string, coreDigest: string, occurrence: number): string {
  return `hunk_${hashParts(["codevalanche.diff_hunk.v1", path, coreDigest, String(occurrence)]).slice(0, 32)}`
}
