/**
 * List windowing core (V-304).
 *
 * Three surfaces grew their own answer to "this list can get long": the diff
 * hunk body window, the sidebar's "Show N more" cap, and the activity ledger's
 * item budget. Only the first one is real windowing; the other two bound the
 * FIRST render and then mount everything once the user asks for the rest. This
 * module is the shared, renderer-free core so a surface can mount a slice
 * instead, without inventing its own geometry.
 *
 * HEIGHT CONTRACT — the deliberate choice, because "variable heights" and
 * "fixed heights" are not the same primitive:
 *
 *   This module takes an EXPLICIT height contract from the caller and never
 *   measures anything itself. `uniform` is O(1) with no allocation and is the
 *   truthful model when the row height is a CSS constant the caller can point
 *   at (a `h-7` sidebar row is 28px by construction, not by measurement).
 *   `measured` takes a per-row height array in which `null` means "not
 *   measured yet" and falls back to the caller's estimate for those rows, so a
 *   list of genuinely variable rows is supported without this file ever
 *   touching the DOM.
 *
 *   Measuring is deliberately left to the React binding: a pure core that
 *   measured would be untestable under `node --test`, which is where every
 *   property below is actually proven.
 *
 * FAIL-VISIBLE — the same law as `codevalancheStudioDiffWindowing.ts`: any geometry
 * this module cannot trust (NaN, non-positive viewport, negative overscan)
 * renders EVERY row. A windowing bug must never be able to hide a row from
 * the reader; over-rendering is only slow, under-rendering is a lie.
 *
 * Dependency-free on purpose so it imports cleanly into `node --test`, server
 * components and the desktop shell.
 */

/** Rows above and below the viewport that stay mounted, so a flick has slack. */
export const DEFAULT_LIST_WINDOW_OVERSCAN = 6

/**
 * Below this many rows a list renders whole. The point is not performance: it
 * is that a short list must be byte-identical to what it rendered before the
 * window existed, so adopting this primitive cannot regress the common case.
 */
export const DEFAULT_LIST_WINDOW_THRESHOLD = 64

type UniformListRowMetrics = {
  kind: "uniform"
  rowCount: number
  /** Height of one row, excluding `gapPx`. */
  rowHeightPx: number
  /** Vertical space BETWEEN rows (a `space-y-*` gap), not after the last one. */
  gapPx?: number
}

type MeasuredListRowMetrics = {
  kind: "measured"
  /** One entry per row. `null` = not measured yet; the estimate stands in. */
  heightsPx: ReadonlyArray<number | null>
  estimatedRowHeightPx: number
  gapPx?: number
}

export type ListRowMetrics = UniformListRowMetrics | MeasuredListRowMetrics

export type ListOffsetIndex = {
  rowCount: number
  gapPx: number
  /** Total scrollable height: every row plus the gaps between them. */
  totalHeightPx: number
  /** Pixels from the list's top edge to the top of `index`. */
  offsetOf(index: number): number
  /** Height of `index` alone, excluding the gap that follows it. */
  heightOf(index: number): number
  /** The first row whose span reaches `px`. Clamped into `[0, rowCount - 1]`. */
  indexAtOffset(px: number): number
  /** True when the caller's contract could not be trusted and everything must render. */
  degraded: boolean
}

export type ListWindow = {
  windowed: boolean
  start: number
  end: number
  topPadPx: number
  bottomPadPx: number
  totalHeightPx: number
}

export type WindowedListRow<T> = {
  key: string
  /** ABSOLUTE index in the source list, never the position within the slice. */
  index: number
  item: T
}

function positiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

function nonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function resolveGap(gapPx: number | undefined): number {
  return nonNegativeFinite(gapPx) ? gapPx : 0
}

function degradedIndex(rowCount: number): ListOffsetIndex {
  const safeCount = Number.isInteger(rowCount) && rowCount > 0 ? rowCount : 0
  return {
    rowCount: safeCount,
    gapPx: 0,
    totalHeightPx: 0,
    offsetOf: () => 0,
    heightOf: () => 0,
    indexAtOffset: () => 0,
    degraded: true,
  }
}

/**
 * Builds the offset index ONCE per metrics identity. The uniform form is
 * arithmetic and allocates nothing; the measured form pays a single O(rowCount)
 * prefix-sum pass and then answers every query in O(1) or O(log n).
 *
 * Callers must hold the result across scroll events. Rebuilding it per scroll
 * is the exact O(rowCount)-per-tick mistake this primitive exists to end.
 */
export function createListOffsetIndex(metrics: ListRowMetrics): ListOffsetIndex {
  if (metrics?.kind === "uniform") {
    const rowCount =
      Number.isInteger(metrics.rowCount) && metrics.rowCount >= 0 ? metrics.rowCount : 0
    if (!positiveFinite(metrics.rowHeightPx)) return degradedIndex(rowCount)
    const rowHeightPx = metrics.rowHeightPx
    const gapPx = resolveGap(metrics.gapPx)
    const stridePx = rowHeightPx + gapPx
    return {
      rowCount,
      gapPx,
      // The trailing gap is not part of the list: n rows have n-1 gaps.
      totalHeightPx: rowCount === 0 ? 0 : rowCount * rowHeightPx + (rowCount - 1) * gapPx,
      offsetOf: (index: number) => Math.max(0, Math.min(rowCount, index)) * stridePx,
      heightOf: () => rowHeightPx,
      indexAtOffset: (px: number) => {
        if (rowCount === 0) return 0
        if (!Number.isFinite(px) || px <= 0) return 0
        return Math.max(0, Math.min(rowCount - 1, Math.floor(px / stridePx)))
      },
      degraded: false,
    }
  }

  if (metrics?.kind === "measured") {
    const heights = Array.isArray(metrics.heightsPx) ? metrics.heightsPx : []
    const rowCount = heights.length
    if (!positiveFinite(metrics.estimatedRowHeightPx)) return degradedIndex(rowCount)
    const estimate = metrics.estimatedRowHeightPx
    const gapPx = resolveGap(metrics.gapPx)

    // offsets[i] = pixels above row i. Length rowCount + 1 so offsets[rowCount]
    // is the total height and no query needs a special case for the last row.
    const offsets = new Float64Array(rowCount + 1)
    const resolved = new Float64Array(rowCount)
    let running = 0
    for (let index = 0; index < rowCount; index += 1) {
      const raw = heights[index]
      // A measured height of 0 is legal (a collapsed row); only a missing or
      // nonsensical measurement falls back to the estimate.
      const height =
        typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : estimate
      resolved[index] = height
      offsets[index] = running
      running += height + (index < rowCount - 1 ? gapPx : 0)
    }
    offsets[rowCount] = running

    return {
      rowCount,
      gapPx,
      totalHeightPx: running,
      offsetOf: (index: number) => offsets[Math.max(0, Math.min(rowCount, index))] ?? 0,
      heightOf: (index: number) =>
        index >= 0 && index < rowCount ? (resolved[index] ?? estimate) : 0,
      indexAtOffset: (px: number) => {
        if (rowCount === 0) return 0
        if (!Number.isFinite(px) || px <= 0) return 0
        // Largest index whose offset is <= px.
        let low = 0
        let high = rowCount - 1
        while (low < high) {
          const middle = (low + high + 1) >> 1
          if ((offsets[middle] ?? 0) <= px) low = middle
          else high = middle - 1
        }
        return low
      },
      degraded: false,
    }
  }

  return degradedIndex(0)
}

/**
 * The slice to mount, plus the pixel pads that keep the scrollbar honest.
 *
 * `topPadPx + rendered rows + bottomPadPx` always equals `totalHeightPx`, so
 * the scroll position a user is at means the same thing before and after the
 * window moves. That identity is what stops windowing from feeling like the
 * content is sliding under the pointer.
 */
export function computeListWindow(input: {
  index: ListOffsetIndex
  scrollTop: number
  viewportHeight: number
  overscan?: number
  threshold?: number
}): ListWindow {
  const index = input?.index
  const rowCount = index?.rowCount ?? 0
  const totalHeightPx = index?.degraded === true ? 0 : (index?.totalHeightPx ?? 0)

  const fullRender: ListWindow = {
    windowed: false,
    start: 0,
    end: rowCount,
    topPadPx: 0,
    bottomPadPx: 0,
    totalHeightPx,
  }

  if (index === undefined || index === null || index.degraded) return fullRender

  const threshold = Number.isInteger(input.threshold) && (input.threshold as number) >= 0
    ? (input.threshold as number)
    : DEFAULT_LIST_WINDOW_THRESHOLD
  if (rowCount <= threshold) return fullRender

  const overscan = Number.isInteger(input.overscan) && (input.overscan as number) >= 0
    ? (input.overscan as number)
    : DEFAULT_LIST_WINDOW_OVERSCAN

  if (!Number.isFinite(input.scrollTop) || !positiveFinite(input.viewportHeight)) {
    return fullRender
  }

  const maxScrollTop = Math.max(0, totalHeightPx - input.viewportHeight)
  const scrollTop = Math.min(Math.max(0, input.scrollTop), maxScrollTop)

  const firstVisible = index.indexAtOffset(scrollTop)
  const lastVisible = index.indexAtOffset(scrollTop + input.viewportHeight)

  const start = Math.max(0, firstVisible - overscan)
  // `lastVisible` is the row the viewport's bottom edge lands IN, so it is
  // included: `+ 1` converts it to an exclusive end before overscan is added.
  const end = Math.min(rowCount, lastVisible + 1 + overscan)

  const topPadPx = index.offsetOf(start)
  // The consumer renders gaps only between mounted children. The gap after
  // the last mounted row belongs to the omitted tail, unless this is the end.
  const boundaryGapPx = end < rowCount && end > start ? index.gapPx : 0
  const bottomPadPx = Math.max(0, totalHeightPx - index.offsetOf(end) + boundaryGapPx)

  return { windowed: true, start, end, topPadPx, bottomPadPx, totalHeightPx }
}

/**
 * KEY CONTRACT.
 *
 * A windowed list's keys must be derived from the ITEM, never from the
 * position in the mounted slice — a slice-relative key makes React reuse the
 * DOM of row 40 for row 900 the moment the window moves, which is how a
 * virtualized list loses focus, selection and input state mid-scroll.
 *
 * This selector enforces it rather than documenting it:
 * - a key the caller cannot produce (empty / not a string) becomes `#<absolute
 *   index>`, which is still stable across scrolling because the index is
 *   absolute;
 * - a DUPLICATE key is disambiguated with the same absolute-index suffix
 *   instead of being handed to React, where duplicates silently collapse rows.
 *
 * Both fallbacks keep every row present and every key stable. Neither hides a
 * row, which is the only outcome that would be worse than being slow.
 */
export function selectWindowedListRows<T>(input: {
  items: ReadonlyArray<T>
  window: ListWindow
  getKey: (item: T, index: number) => string
}): WindowedListRow<T>[] {
  const items = Array.isArray(input?.items) ? input.items : []
  const window = input?.window
  const start = Math.max(0, Math.min(items.length, window?.start ?? 0))
  const end = Math.max(start, Math.min(items.length, window?.end ?? items.length))

  const rows: WindowedListRow<T>[] = []
  const seen = new Set<string>()
  for (let index = start; index < end; index += 1) {
    const item = items[index] as T
    let key: string
    try {
      key = input.getKey(item, index)
    } catch {
      key = ""
    }
    if (typeof key !== "string" || key.length === 0) key = `#${index}`
    if (seen.has(key)) key = `${key}#${index}`
    seen.add(key)
    rows.push({ key, index, item })
  }
  return rows
}

/**
 * Scrolls `index` into view by returning the scrollTop that puts it just
 * inside the viewport, or `null` when it is already fully visible. Windowed
 * rows cannot be reached by the browser's own `scrollIntoView` while they are
 * unmounted, so keyboard navigation needs this.
 */
export function resolveListScrollIntoView(input: {
  index: ListOffsetIndex
  target: number
  scrollTop: number
  viewportHeight: number
}): number | null {
  const index = input?.index
  if (index === undefined || index === null || index.degraded) return null
  if (!Number.isInteger(input.target) || input.target < 0 || input.target >= index.rowCount) {
    return null
  }
  if (!Number.isFinite(input.scrollTop) || !positiveFinite(input.viewportHeight)) return null

  const top = index.offsetOf(input.target)
  const bottom = top + index.heightOf(input.target)
  if (top < input.scrollTop) return top
  if (bottom > input.scrollTop + input.viewportHeight) {
    return Math.max(0, bottom - input.viewportHeight)
  }
  return null
}
