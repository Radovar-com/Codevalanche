/**
 * Find in the terminal's output (Ctrl+F), as VS Code's terminal does.
 *
 * Pure, so the matching is tested as matching: the surface hands over the
 * buffer's rows and gets back where each match starts and how long it is.
 * A row that wraps onto the next is one line of output, so a word broken by the
 * terminal's width is still found.
 */

/** One buffer row: its text, and whether it continues the row above it. */
export type CodevalancheStudioTerminalFindRow = { readonly text: string; readonly wrapped: boolean }
/** Where a match starts (buffer row and column) and how many cells it covers. */
export type CodevalancheStudioTerminalFindMatch = { readonly row: number; readonly col: number; readonly length: number }

/** Enough for any real search; a query that matches more is too broad to step through. */
const CODEVALANCHE_STUDIO_TERMINAL_FIND_LIMIT = 1000

/** Every match of `query` in the rows, top to bottom, ignoring case. */
export function findCodevalancheStudioTerminalMatches(
  rows: readonly CodevalancheStudioTerminalFindRow[],
  query: string,
): CodevalancheStudioTerminalFindMatch[] {
  if (!query) return []
  const matches: CodevalancheStudioTerminalFindMatch[] = []
  let start = 0
  while (start < rows.length) {
    let end = start + 1
    while (end < rows.length && rows[end]!.wrapped) end += 1
    const parts = rows.slice(start, end).map(row => row.text)
    const line = parts.join("")
    // Lower-casing that changes a length would shift every column after it.
    const folded = line.toLowerCase()
    const needle = query.toLowerCase()
    const [haystack, target] = folded.length === line.length && needle.length === query.length
      ? [folded, needle]
      : [line, query]
    for (let at = haystack.indexOf(target); at >= 0; at = haystack.indexOf(target, at + target.length)) {
      let offset = at
      let row = start
      for (const part of parts) {
        if (offset < part.length || row === end - 1) break
        offset -= part.length
        row += 1
      }
      matches.push({ row, col: offset, length: target.length })
      if (matches.length >= CODEVALANCHE_STUDIO_TERMINAL_FIND_LIMIT) return matches
    }
    start = end
  }
  return matches
}

/** The next (1) or previous (-1) match, wrapping around; the last match when none is chosen yet. */
export function stepCodevalancheStudioTerminalMatch(count: number, current: number | null, direction: 1 | -1): number | null {
  if (count <= 0) return null
  if (current === null || current >= count) return count - 1
  return (current + direction + count) % count
}
