// Line-based three-way merge (diff3) for editor conflict resolution.
// Pure and bounded: inputs above the DP cell limit are refused truthfully
// instead of freezing the UI. Output is LF-normalized; the save path
// restores the file's real line endings.

import { normalizeCodevalancheStudioEditorLineEndings } from "../_components/CodevalancheStudioCodeWorkspace.helpers.ts"

export type ThreeWayMergeResult =
  | { kind: "clean"; merged: string }
  | { kind: "conflicted"; merged: string; conflictCount: number }
  | { kind: "unmergeable"; reason: "too_large" }

const MERGE_DP_CELL_LIMIT = 9_000_000

export function mergeThreeWayText(input: {
  base: string
  ours: string
  theirs: string
}): ThreeWayMergeResult {
  const base = normalizeCodevalancheStudioEditorLineEndings(input.base).split("\n")
  const ours = normalizeCodevalancheStudioEditorLineEndings(input.ours).split("\n")
  const theirs = normalizeCodevalancheStudioEditorLineEndings(input.theirs).split("\n")

  const matchesWithOurs = matchLines(base, ours)
  const matchesWithTheirs = matchLines(base, theirs)
  if (!matchesWithOurs || !matchesWithTheirs) {
    return { kind: "unmergeable", reason: "too_large" }
  }

  const merged: string[] = []
  let conflictCount = 0
  let baseIndex = 0
  let oursIndex = 0
  let theirsIndex = 0

  // Admitted files may contain more lines than V8 accepts as call arguments.
  // Append without a variadic push, retaining every line and separator.
  const appendLines = (lines: string[]) => {
    for (const line of lines) merged.push(line)
  }

  const emitChunk = (
    baseEnd: number,
    oursEnd: number,
    theirsEnd: number,
  ) => {
    const baseSlice = base.slice(baseIndex, baseEnd)
    const oursSlice = ours.slice(oursIndex, oursEnd)
    const theirsSlice = theirs.slice(theirsIndex, theirsEnd)
    if (linesEqual(oursSlice, baseSlice)) {
      appendLines(theirsSlice)
    } else if (linesEqual(theirsSlice, baseSlice) || linesEqual(oursSlice, theirsSlice)) {
      appendLines(oursSlice)
    } else {
      conflictCount++
      merged.push("<<<<<<< ours")
      appendLines(oursSlice)
      merged.push("=======")
      appendLines(theirsSlice)
      merged.push(">>>>>>> theirs")
    }
  }

  while (baseIndex < base.length || oursIndex < ours.length || theirsIndex < theirs.length) {
    let stableBase = -1
    for (let candidate = baseIndex; candidate < base.length; candidate++) {
      const inOurs = matchesWithOurs.get(candidate)
      const inTheirs = matchesWithTheirs.get(candidate)
      if (inOurs !== undefined && inOurs >= oursIndex && inTheirs !== undefined && inTheirs >= theirsIndex) {
        stableBase = candidate
        break
      }
    }
    if (stableBase === -1) {
      emitChunk(base.length, ours.length, theirs.length)
      break
    }
    const stableOurs = matchesWithOurs.get(stableBase)!
    const stableTheirs = matchesWithTheirs.get(stableBase)!
    if (stableBase > baseIndex || stableOurs > oursIndex || stableTheirs > theirsIndex) {
      emitChunk(stableBase, stableOurs, stableTheirs)
    }
    merged.push(base[stableBase])
    baseIndex = stableBase + 1
    oursIndex = stableOurs + 1
    theirsIndex = stableTheirs + 1
  }

  const mergedText = merged.join("\n")
  return conflictCount > 0
    ? { kind: "conflicted", merged: mergedText, conflictCount }
    : { kind: "clean", merged: mergedText }
}

// Longest-common-subsequence alignment of base lines to side lines, as a
// monotonic base-index -> side-index map. Returns null when the trimmed
// middle would exceed the DP budget.
function matchLines(base: string[], side: string[]): Map<number, number> | null {
  const matches = new Map<number, number>()
  const maxShared = Math.min(base.length, side.length)
  let prefixLength = 0
  while (prefixLength < maxShared && base[prefixLength] === side[prefixLength]) {
    matches.set(prefixLength, prefixLength)
    prefixLength++
  }
  let suffixLength = 0
  while (
    suffixLength < maxShared - prefixLength
    && base[base.length - 1 - suffixLength] === side[side.length - 1 - suffixLength]
  ) {
    suffixLength++
    matches.set(base.length - suffixLength, side.length - suffixLength)
  }

  const baseMiddle = base.slice(prefixLength, base.length - suffixLength)
  const sideMiddle = side.slice(prefixLength, side.length - suffixLength)
  if (baseMiddle.length === 0 || sideMiddle.length === 0) return matches
  if (baseMiddle.length * sideMiddle.length > MERGE_DP_CELL_LIMIT) return null

  const width = sideMiddle.length + 1
  const table = new Uint32Array((baseMiddle.length + 1) * width)
  for (let row = baseMiddle.length - 1; row >= 0; row--) {
    for (let column = sideMiddle.length - 1; column >= 0; column--) {
      table[row * width + column] = baseMiddle[row] === sideMiddle[column]
        ? table[(row + 1) * width + column + 1] + 1
        : Math.max(table[(row + 1) * width + column], table[row * width + column + 1])
    }
  }
  let row = 0
  let column = 0
  while (row < baseMiddle.length && column < sideMiddle.length) {
    if (baseMiddle[row] === sideMiddle[column]) {
      matches.set(prefixLength + row, prefixLength + column)
      row++
      column++
    } else if (table[(row + 1) * width + column] >= table[row * width + column + 1]) {
      row++
    } else {
      column++
    }
  }
  return matches
}

function linesEqual(left: string[], right: string[]) {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false
  }
  return true
}
