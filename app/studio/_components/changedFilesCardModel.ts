import type {
  CodevalancheWorkspaceAssistantFileChange,
  CodevalancheWorkspaceCompareResult,
} from "../../../lib/codevalanche/workspace/workspaceSchemas.ts"

export type ChangedFileLineCounts = {
  added: number
  deleted: number
  partial?: true
  unknown?: true
}

export function getChangedFileCounts(
  change: CodevalancheWorkspaceAssistantFileChange | null,
  diff?: CodevalancheWorkspaceCompareResult["files"][number] | null,
): ChangedFileLineCounts | null {
  if (!change && !diff) {
    return null
  }

  if (diff?.status === "modified") {
    const hunkCounts = countChangedHunkLines(diff)
    if (hunkCounts) {
      return hunkCounts
    }
    const previewCounts = countChangedPreviewLines(diff)
    if (previewCounts.added > 0 || previewCounts.deleted > 0) {
      return { ...previewCounts, partial: true }
    }
    return { added: 0, deleted: 0, unknown: true }
  }

  if (!change && diff) {
    if (diff.status === "added") {
      return {
        added: Math.max(0, diff.afterLineCount),
        deleted: 0,
      }
    }
    if (diff.status === "removed") {
      return {
        added: 0,
        deleted: Math.max(0, diff.beforeLineCount),
      }
    }
    return null
  }

  if (!change) {
    return null
  }

  if (change.changeType === "created") {
    return {
      added: change.nextLineCount,
      deleted: 0,
    }
  }

  if (change.changeType === "deleted") {
    return {
      added: 0,
      deleted: change.previousLineCount,
    }
  }

  if (change.changeType === "noop") {
    return null
  }

  return { added: 0, deleted: 0, unknown: true }
}

function countChangedHunkLines(
  diff: CodevalancheWorkspaceCompareResult["files"][number],
): ChangedFileLineCounts | null {
  if (!diff.hunks?.length) return null
  const counts = diff.hunks.flatMap((hunk) => hunk.lines).reduce(
    (accumulator, line) => {
      if (line.type === "add") accumulator.added += 1
      if (line.type === "remove") accumulator.deleted += 1
      return accumulator
    },
    { added: 0, deleted: 0 },
  )
  return diff.hunks.some((hunk) => hunk.truncated)
    ? { ...counts, partial: true }
    : counts
}

function countChangedPreviewLines(diff: CodevalancheWorkspaceCompareResult["files"][number]): ChangedFileLineCounts {
  return diff.previewLines.reduce(
    (accumulator, line) => {
      if (line.type === "add") {
        return { ...accumulator, added: accumulator.added + 1 }
      }
      if (line.type === "remove") {
        return { ...accumulator, deleted: accumulator.deleted + 1 }
      }
      return accumulator
    },
    { added: 0, deleted: 0 },
  )
}

/**
 * How many changed files a card opens on its own. Up to this many, every
 * file's diff is shown at once: the person sees what the run changed with no
 * click, as one place shows a turn's whole diff elsewhere. A larger change
 * keeps its rows closed so the transcript stays readable (28 Nov 2026).
 */
const CHANGED_FILES_OPEN_BY_DEFAULT_MAX = 3

export function isChangedFileOpenByDefault(fileCount: number): boolean {
  return fileCount > 0 && fileCount <= CHANGED_FILES_OPEN_BY_DEFAULT_MAX
}
