/**
 * Viewport-bounded row mounting for the conversation sidebar (WP-SIDEBARPROFILE,
 * M-FE::R04). Pure: the component owns the DOM reads, this module owns the arithmetic.
 *
 * WHAT WAS MEASURED (tests/profiling/codevalanche-sidebar-lists.profile.mts, real
 * SidebarListsView + ConversationRow + Radix menus, synthetic data): pressing "Show more"
 * on a project of 500 conversations mounts 500 rows, on 5,000 it mounts 5,000. The
 * explicit "Show N more" compaction bounds only the FIRST render; once expanded, every row
 * the list returns is mounted. That is the cost this module removes, and nothing else:
 * every conversation stays in the list, "Show more" keeps its meaning, and the data the
 * list holds is untouched. Only which rows are in the DOM changes.
 *
 * THE CONTRACT, per list:
 *   - A list of `threshold` rows or fewer is not windowed at all and renders exactly the
 *     rows it always rendered.
 *   - Above it, the rows that intersect the scroll viewport, plus `overscan` rows either
 *     side, are mounted. Every other row is stood in for by an empty spacer of exactly the
 *     height it would have had, so the scrollbar, the scroll position and the position of
 *     every mounted row mean what they meant before windowing.
 *   - A row the sidebar must not lose (the open conversation, the tab stop, the focused
 *     row, a row being dragged) is mounted wherever it is, as an extra run with its own
 *     spacers. Rows are keyed by identity, never by position, so a row moving between the
 *     window and an extra run keeps its DOM, its focus and its pointer capture.
 *   - The list is never trusted blind: a geometry this module cannot use is replaced by a
 *     fixed fallback, not by an empty list. A windowing mistake may cost accuracy for one
 *     frame; it can never delete a row from the reader (they are still reachable by scroll
 *     and by keyboard), which is the fail-visible law of lib/ui/listWindowing.ts.
 *
 * ROW GEOMETRY. The sidebar's rows are one height per density setting (a CSS variable in
 * rem, 1.4875 / 1.75 / 2.0125 rem, so a fraction of a pixel), separated by one constant
 * gap. The component measures the real rendered pixels instead of assuming them, because
 * a fraction of a pixel per row is hundreds of pixels after a few thousand rows.
 */

/** A list this long or shorter renders every row. Below ~100 rows the measured cost is not worth a window. */
export const SIDEBAR_ROW_WINDOW_THRESHOLD = 100
/** Rows mounted above and below the viewport so a flick of the wheel has slack. */
export const SIDEBAR_ROW_WINDOW_OVERSCAN = 10
/** Used until the real geometry has been measured, and whenever it cannot be (a hidden sidebar reads 0). */
export const SIDEBAR_ROW_WINDOW_FALLBACK_VIEWPORT_PX = 900
export const SIDEBAR_ROW_WINDOW_FALLBACK_ROW_HEIGHT_PX = 28
export const SIDEBAR_ROW_WINDOW_FALLBACK_GAP_PX = 2

/** Pixel geometry of one list inside its scroll container. Every value is a CSS pixel. */
export type SidebarRowWindowGeometry = {
  rowHeightPx: number
  gapPx: number
  /** Distance from the top of the scroller's CONTENT to the top of this list. */
  listTopPx: number
  scrollTopPx: number
  viewportHeightPx: number
}

/** The rows that intersect the viewport: absolute indices, inclusive, unclamped (negative / past the end when off screen). */
export type SidebarRowVisibleSpan = { first: number; last: number }

type SidebarRowRun = { start: number; end: number }

export type SidebarRowWindowPlan = {
  engaged: boolean
  /** Ascending, disjoint, non-adjacent runs of mounted absolute indices, `end` exclusive. Whole list when not engaged. */
  runs: readonly SidebarRowRun[]
  /** Every mounted index, ascending. */
  mounted: number
}

const positiveFinite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0
const nonNegativeFinite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0

/** Replaces any value the arithmetic cannot use with the fallback; never throws, never returns NaN. */
export function normalizeSidebarRowWindowGeometry(input: Partial<SidebarRowWindowGeometry> | null | undefined): SidebarRowWindowGeometry {
  return {
    rowHeightPx: positiveFinite(input?.rowHeightPx) ? input.rowHeightPx : SIDEBAR_ROW_WINDOW_FALLBACK_ROW_HEIGHT_PX,
    gapPx: nonNegativeFinite(input?.gapPx) ? input.gapPx : SIDEBAR_ROW_WINDOW_FALLBACK_GAP_PX,
    listTopPx: typeof input?.listTopPx === "number" && Number.isFinite(input.listTopPx) ? input.listTopPx : 0,
    scrollTopPx: nonNegativeFinite(input?.scrollTopPx) ? input.scrollTopPx : 0,
    viewportHeightPx: positiveFinite(input?.viewportHeightPx) ? input.viewportHeightPx : SIDEBAR_ROW_WINDOW_FALLBACK_VIEWPORT_PX,
  }
}

/**
 * Which rows the viewport touches. Row i occupies [i * stride, i * stride + height] below the list's top
 * edge, so the answer is arithmetic. Deliberately generous by up to one row at each edge (the whole stride
 * cell counts, gap included): a row that is mounted but not visible costs nothing, a row that is visible and
 * not mounted is the defect. Unclamped, so a list that is entirely below or above the viewport reports a span
 * that misses it and mounts nothing but the rows it was told to keep.
 */
export function resolveSidebarRowVisibleSpan(input: Partial<SidebarRowWindowGeometry> | null | undefined): SidebarRowVisibleSpan {
  const geometry = normalizeSidebarRowWindowGeometry(input)
  const stride = geometry.rowHeightPx + geometry.gapPx
  const top = geometry.scrollTopPx - geometry.listTopPx
  return {
    first: Math.floor(top / stride),
    last: Math.floor((top + geometry.viewportHeightPx) / stride),
  }
}

/**
 * The runs of rows to mount.
 *
 * `keepIndices` are absolute indices (already resolved from ids by the caller) that stay mounted wherever the
 * viewport is; out-of-range and non-integer entries are ignored, never trusted.
 */
export function planSidebarRowWindow(input: {
  rowCount: number
  span: SidebarRowVisibleSpan
  keepIndices?: readonly number[]
  threshold?: number
  overscan?: number
}): SidebarRowWindowPlan {
  const rowCount = Number.isInteger(input.rowCount) && input.rowCount > 0 ? input.rowCount : 0
  const threshold = Number.isInteger(input.threshold) && (input.threshold as number) >= 0 ? (input.threshold as number) : SIDEBAR_ROW_WINDOW_THRESHOLD
  if (rowCount <= threshold) {
    return { engaged: false, runs: rowCount === 0 ? [] : [{ start: 0, end: rowCount }], mounted: rowCount }
  }
  const overscan = Number.isInteger(input.overscan) && (input.overscan as number) >= 0 ? (input.overscan as number) : SIDEBAR_ROW_WINDOW_OVERSCAN
  const first = Number.isFinite(input.span?.first) ? Math.floor(input.span.first) : 0
  const last = Number.isFinite(input.span?.last) ? Math.floor(input.span.last) : first
  const windowStart = Math.max(0, first - overscan)
  const windowEnd = Math.min(rowCount, Math.max(first, last) + 1 + overscan)
  const raw: SidebarRowRun[] = windowStart < windowEnd ? [{ start: windowStart, end: windowEnd }] : []
  for (const index of input.keepIndices ?? []) {
    if (Number.isInteger(index) && index >= 0 && index < rowCount) raw.push({ start: index, end: index + 1 })
  }
  raw.sort((left, right) => left.start - right.start || left.end - right.end)
  const runs: SidebarRowRun[] = []
  let mounted = 0
  for (const run of raw) {
    const previous = runs[runs.length - 1]
    if (previous && run.start <= previous.end) previous.end = Math.max(previous.end, run.end)
    else runs.push({ ...run })
  }
  for (const run of runs) mounted += run.end - run.start
  return { engaged: true, runs, mounted }
}

/**
 * Height of the empty stand-in for `skippedRows` consecutive unmounted rows, given that the list lays its
 * children out with `gapPx` between each pair (a `space-y` stack): the spacer is itself a child, so the gap
 * above it and the gap below it are added around it by the layout, and are taken off here.
 *
 *   spacer = skipped * (rowHeight + gap) - gap
 *
 * With that, the top of mounted row i is exactly `i * (rowHeight + gap)` below the list's top whatever is or
 * is not mounted before it, and the list's total height is `n * rowHeight + (n - 1) * gap` either way.
 */
export function sidebarRowWindowSpacerPx(skippedRows: number, rowHeightPx: number, gapPx: number): number {
  if (!(skippedRows > 0)) return 0
  return Math.max(0, skippedRows * (rowHeightPx + gapPx) - gapPx)
}

/**
 * One entry of what the list renders, in order: a spacer standing in for rows, or a mounted row.
 *
 * A spacer is identified by the row that FOLLOWS it (`beforeIndex`; null for the one after the last mounted row), never by
 * its place in the sequence. The renderer keys spacers that way, and the reason is not cosmetic: keyed by ordinal, "the first
 * spacer" is a different element after every move of the window, React sees a surviving row jump over it, and a row that
 * React moves is removed and reinserted in the DOM - it loses focus and, mid-drag, its pointer capture. Keyed by the row
 * that follows, the rows that survive a move of the window keep their relative order and none of them is touched.
 */
export type SidebarRowWindowChild =
  | { kind: "spacer"; beforeIndex: number | null; skippedRows: number; heightPx: number }
  | { kind: "row"; index: number }

export function layoutSidebarRowWindow(input: {
  rowCount: number
  plan: SidebarRowWindowPlan
  rowHeightPx: number
  gapPx: number
}): SidebarRowWindowChild[] {
  const children: SidebarRowWindowChild[] = []
  let cursor = 0
  const spacer = (until: number, beforeIndex: number | null) => {
    if (until <= cursor) return
    children.push({ kind: "spacer", beforeIndex, skippedRows: until - cursor, heightPx: sidebarRowWindowSpacerPx(until - cursor, input.rowHeightPx, input.gapPx) })
  }
  for (const run of input.plan.runs) {
    spacer(run.start, run.start)
    for (let index = run.start; index < run.end; index += 1) children.push({ kind: "row", index })
    cursor = run.end
  }
  spacer(input.rowCount, null)
  return children
}

/** Offscreen folders have the same empty window until they approach the viewport. */
export function stabilizeSidebarRowWindowSpan(span: SidebarRowVisibleSpan, rowCount: number): SidebarRowVisibleSpan {
  if (span.last < -SIDEBAR_ROW_WINDOW_OVERSCAN) {
    return { first: -SIDEBAR_ROW_WINDOW_OVERSCAN - 1, last: -SIDEBAR_ROW_WINDOW_OVERSCAN - 1 }
  }
  if (span.first >= rowCount + SIDEBAR_ROW_WINDOW_OVERSCAN) {
    return { first: rowCount + SIDEBAR_ROW_WINDOW_OVERSCAN, last: rowCount + SIDEBAR_ROW_WINDOW_OVERSCAN }
  }
  return span
}
