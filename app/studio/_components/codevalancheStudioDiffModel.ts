import { createCodevalancheCodeHighlighter, type CodevalancheCodeHighlighter } from "./codevalancheStudioAssistantCodeHighlight.ts"
import { normalizeUnifiedDiffPath } from "./codevalancheUnifiedDiffText.ts"

export type DiffLine = { type: "context" | "add" | "remove"; value: string; sourceLine?: number | null }
export type DiffSourceRow = {
  id: string
  kind: DiffLine["type"] | "meta" | "hunk" | "note"
  value: string
  oldLine: number | null
  newLine: number | null
  path?: string
  annotationSide?: "old" | "new" | "both"
}
export type DiffDisplayRow = {
  id: string
  kind: DiffSourceRow["kind"] | "pair" | "fold"
  left: DiffSourceRow | null
  right: DiffSourceRow | null
  hiddenCount?: number
  comparison?: { before: string; after: string }
}
type Range = [number, number]
const hunkPattern = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** Presentation only: the original patch remains the clipboard authority. */
export function parseDiffPatch(patch: string): DiffSourceRow[] {
  if (!patch) return []
  const lines = patch.split("\n")
  if (lines.at(-1) === "") lines.pop()
  let oldLine = 0,
    newLine = 0,
    oldRemaining = 0,
    newRemaining = 0
  let path: string | undefined
  let previousKind: DiffSourceRow["kind"] = "meta"
  let binary = false
  const rows = lines.map((raw, index) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    const row: DiffSourceRow = {
      id: String(index),
      kind: "meta",
      value: line,
      oldLine: null,
      newLine: null,
      path,
    }
    const match = hunkPattern.exec(line)
    if (match) {
      oldLine = Number(match[1])
      newLine = Number(match[3])
      oldRemaining = Number(match[2] ?? 1)
      newRemaining = Number(match[4] ?? 1)
      row.kind = "hunk"
    } else if (line.startsWith("\\")) {
      row.kind = "note"
      row.annotationSide =
        previousKind === "remove"
          ? "old"
          : previousKind === "add"
            ? "new"
            : "both"
    } else if (
      (oldRemaining > 0 || newRemaining > 0) &&
      /^[ +-]|^$/.test(line)
    ) {
      row.kind =
        line[0] === "+" ? "add" : line[0] === "-" ? "remove" : "context"
      row.value = line.slice(line === "" ? 0 : 1)
      if (row.kind !== "add") {
        row.oldLine = oldLine++
        oldRemaining--
      }
      if (row.kind !== "remove") {
        row.newLine = newLine++
        newRemaining--
      }
    } else {
      oldRemaining = newRemaining = 0
      if (line.startsWith("+++ ") && line !== "+++ /dev/null")
        path = normalizeUnifiedDiffPath(line.slice(4))
      else if (line.startsWith("--- ")) path = normalizeUnifiedDiffPath(line.slice(4))
      else if (line.startsWith("diff --git ")) path = undefined
      row.path = path
    }
    if (row.kind !== "note") previousKind = row.kind
    return row
  })
  // The encoded bytes of a binary file are for Git; "GIT binary patch" says it all to a person.
  return rows.filter(row => {
    if (row.kind !== "meta") return true
    if (row.value.startsWith("diff --git ")) binary = false
    const hidden = binary
    if (row.value === "GIT binary patch") binary = true
    return !hidden
  })
}

export function projectDiffHunk(input: {
  header?: string
  lines: readonly DiffLine[]
  truncated?: boolean
  oldStart?: number
  newStart?: number
  path?: string
}): DiffSourceRow[] {
  const match = input.header ? hunkPattern.exec(input.header) : null
  let oldLine = input.oldStart ?? (match ? Number(match[1]) : null)
  let newLine = input.newStart ?? (match ? Number(match[3]) : null)
  const result: DiffSourceRow[] = input.header
    ? [
        {
          id: "header",
          kind: "hunk",
          value: input.header,
          oldLine: null,
          newLine: null,
          path: input.path,
        },
      ]
    : []
  input.lines.forEach((line, index) => {
    // A read-only sample can jump to a later change. Its gap markers
    // have no source line. Editable patches always use the hunk ranges.
    const source = input.truncated ? line.sourceLine : undefined
    result.push({
      id: String(index),
      kind: line.type,
      value: line.value,
      oldLine: line.type === "add" ? null : source === undefined ? oldLine : source,
      newLine: line.type === "remove" ? null : source === undefined ? newLine : source,
      path: input.path,
    })
    if (line.type !== "add" && oldLine !== null) oldLine++
    if (line.type !== "remove" && newLine !== null) newLine++
  })
  return result
}

/** One word segmenter for every line pair; building one costs as much as segmenting a line. */
const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "word" })

/**
 * Bounded word LCS. Intl keeps combining marks and emoji sequences intact.
 *
 * Words both lines share at their start are matched before the table is
 * built, so an edit near the end of a long line fills a small table instead of
 * every word against every word. The backtrace already matched equal words
 * first, so the ranges are the same ones the full table gave
 * (tests/shared/perf-23n-diff-word-changes.test.mts checks this against the
 * previous implementation on generated pairs).
 */
export function wordChanges(
  before: string,
  after: string
): { old: Range[]; new: Range[] } {
  if (before === after) return { old: [], new: [] }
  const whole = () => ({
    old: before ? [[0, before.length] as Range] : [],
    new: after ? [[0, after.length] as Range] : [],
  })
  if (before.length + after.length > 16384) return whole()
  const a = Array.from(WORD_SEGMENTER.segment(before)),
    b = Array.from(WORD_SEGMENTER.segment(after))
  if (a.length > 256 || b.length > 256) return whole()
  let head = 0
  while (head < a.length && head < b.length && a[head]!.segment === b[head]!.segment) head++
  // Only the shared START is trimmed: the backtrace walks forward and prefers
  // removed words on a tie, so trimming a shared end can move a highlight.
  const aEnd = a.length,
    bEnd = b.length
  // table[i][j] for head <= i <= aEnd, head <= j <= bEnd, flattened.
  const width = bEnd - head + 1
  const table = new Uint16Array((aEnd - head + 1) * width)
  const at = (i: number, j: number) => (i - head) * width + (j - head)
  for (let i = aEnd - 1; i >= head; i--)
    for (let j = bEnd - 1; j >= head; j--)
      table[at(i, j)] =
        a[i]!.segment === b[j]!.segment
          ? table[at(i + 1, j + 1)]! + 1
          : Math.max(table[at(i + 1, j)]!, table[at(i, j + 1)]!)
  const result: { old: Range[]; new: Range[] } = { old: [], new: [] }
  function add(ranges: Range[], segment: { index: number; segment: string }) {
    const end = segment.index + segment.segment.length,
      previous = ranges.at(-1)
    if (previous && previous[1] === segment.index) previous[1] = end
    else ranges.push([segment.index, end])
  }
  let i = head,
    j = head
  while (i < aEnd || j < bEnd) {
    if (i < aEnd && j < bEnd && a[i]!.segment === b[j]!.segment) {
      i++
      j++
    } else if (
      i < aEnd &&
      (j === bEnd || table[at(i + 1, j)]! >= table[at(i, j + 1)]!)
    )
      add(result.old, a[i++]!)
    else add(result.new, b[j++]!)
  }
  return result
}

export function buildDiffRows(
  source: readonly DiffSourceRow[],
  mode: "unified" | "split",
  expanded: ReadonlySet<string>,
  changesOnly = false,
): DiffDisplayRow[] {
  const result: DiffDisplayRow[] = []
  const single = (line: DiffSourceRow): DiffDisplayRow => ({
    id: line.id,
    kind: line.kind,
    left: line.kind === "add" ? null : line,
    right: line.kind === "remove" ? null : line,
  })
  for (let i = 0; i < source.length;) {
    const line = source[i]!
    if (line.kind === "context") {
      let end = i + 1
      while (end < source.length && source[end]!.kind === "context") end++
      const id = `fold-${line.id}`
      const margin = changesOnly ? 0 : 3
      if (end - i > margin * 2 && !expanded.has(id)) {
        source.slice(i, i + margin).forEach((r) => result.push(single(r)))
        result.push({
          id,
          kind: "fold",
          left: null,
          right: null,
          hiddenCount: end - i - margin * 2,
        })
        source.slice(end - margin, end).forEach((r) => result.push(single(r)))
      } else source.slice(i, end).forEach((r) => result.push(single(r)))
      i = end
      continue
    }
    if (line.kind !== "remove" && line.kind !== "add") {
      result.push(single(line))
      i++
      continue
    }
    const removed: DiffSourceRow[] = [],
      added: DiffSourceRow[] = []
    let end = i
    while (
      end < source.length &&
      (source[end]!.kind === "remove" ||
        source[end]!.kind === "add" ||
        source[end]!.kind === "note")
    ) {
      const row = source[end++]!
      if (row.kind === "remove") removed.push(row)
      else if (row.kind === "add") added.push(row)
    }
    const comparison = (j: number) =>
      removed[j] && added[j]
        ? { before: removed[j]!.value, after: added[j]!.value }
        : undefined
    if (mode === "split") {
      for (let j = 0; j < Math.max(removed.length, added.length); j++)
        result.push({
          id: `pair-${removed[j]?.id ?? added[j]!.id}`,
          kind: "pair",
          left: removed[j] ?? null,
          right: added[j] ?? null,
          comparison: comparison(j),
        })
      for (const note of source.slice(i, end).filter((r) => r.kind === "note"))
        result.push({
          ...single(note),
          left: note.annotationSide === "new" ? null : note,
          right: note.annotationSide === "old" ? null : note,
        })
    } else {
      const comparisons = new Map<string, ReturnType<typeof comparison>>()
      removed.forEach((r, j) => comparisons.set(r.id, comparison(j)))
      added.forEach((r, j) => comparisons.set(r.id, comparison(j)))
      for (const row of source.slice(i, end))
        result.push({ ...single(row), comparison: comparisons.get(row.id) })
    }
    i = end
  }
  return result
}

// sugar-high stays out of the Studio first-load chunk: it loads with the first
// diff, and lines render escaped (with their word marks) until it resolves.
let highlight: CodevalancheCodeHighlighter | null = null
let highlighterLoad: Promise<void> | null = null
export function loadDiffHighlighter(): Promise<void> {
  highlighterLoad ??= Promise.all([import("sugar-high"), import("sugar-high/presets")]).then(
    ([sugarHigh, presets]) => {
      highlight = createCodevalancheCodeHighlighter(sugarHigh, presets)
    }
  )
  return highlighterLoad
}
export const isDiffHighlighterReady = () => highlight !== null
/** Insert marks only inside escaped text nodes emitted by our existing highlighter. */
export function highlightDiffLine(
  value: string,
  language: string | null,
  marks: readonly Range[] = []
): string {
  const escape = (text: string) =>
    text.replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c]!
    )
  // Syntax token DOM is bounded as well as row DOM, including minified sources.
  // Keep ANSI bytes as code rather than interpreting them as terminal escapes.
  if (!highlight || value.length > 8192 || value.includes(String.fromCharCode(27))) {
    let cursor = 0,
      result = ""
    for (const [start, end] of marks) {
      result +=
        escape(value.slice(cursor, start)) +
        "<mark>" +
        escape(value.slice(start, end)) +
        "</mark>"
      cursor = end
    }
    return result + escape(value.slice(cursor))
  }
  const html = highlight(value, language)
  if (!marks.length) return html
  let offset = 0
  return html
    .split(/(<[^>]*>)/)
    .map((part) => {
      if (part.startsWith("<")) return part
      let output = "",
        active = false
      for (const character of part.match(
        /&(?:#\d+|#x[\da-f]+|\w+);|[^&]|&/gi
      ) || []) {
        const marked = marks.some(
          ([start, end]) => offset >= start && offset < end
        )
        if (marked !== active) {
          output += marked ? "<mark>" : "</mark>"
          active = marked
        }
        output += character
        offset++
      }
      return output + (active ? "</mark>" : "")
    })
    .join("")
}
