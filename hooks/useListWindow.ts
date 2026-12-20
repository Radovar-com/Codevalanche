"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

// Relative + explicit extension on purpose: these bindings are exercised
// directly under `node --test`, which does not resolve the `@/` alias.
import {
  computeListWindow,
  createListOffsetIndex,
  selectWindowedListRows,
  type ListOffsetIndex,
  type ListWindow,
  type WindowedListRow,
} from "../lib/ui/listWindowing.ts"

export type UseListWindowInput<T> = {
  items: ReadonlyArray<T>
  /** Must be derived from the item. See the key contract in `listWindowing.ts`. */
  getKey: (item: T, index: number) => string
  /**
   * `uniform` when the row height is a CSS constant you can point at.
   * `measured` when rows genuinely differ and heights come back from the DOM.
   */
  mode?: "uniform" | "measured"
  /** Uniform row height, or the estimate standing in for unmeasured rows. */
  rowHeightPx: number
  gapPx?: number
  overscan?: number
  threshold?: number
  /**
   * Height used before the scroll container has been laid out. It only has to
   * be big enough to cover the first paint; the ref callback corrects it.
   */
  initialViewportHeightPx?: number
}

export type UseListWindowResult<T> = {
  window: ListWindow
  rows: WindowedListRow<T>[]
  offsetIndex: ListOffsetIndex
  /** For a list inside the viewport. Use this OR separate spacer rows, never both. */
  contentProps: {
    style: { paddingTop: number; paddingBottom: number } | undefined
  }
  /** Spread onto the scroll container. */
  viewportProps: {
    onScroll: (event: { currentTarget: { scrollTop: number } }) => void
    ref: (element: { clientHeight: number; scrollTop?: number } | null) => void
  }
  /** `measured` mode only: spread as a ref onto each rendered row. */
  measureRow: (index: number) => (element: { offsetHeight: number } | null) => void
}

/**
 * React binding for `lib/ui/listWindowing.ts` (V-304).
 *
 * Every decision lives in the pure core; this file owns only the three things
 * React has to own — the scroll position, the measured viewport height, and
 * (in `measured` mode) the per-row heights the DOM reports back.
 *
 * The offset index is rebuilt only when the row COUNT, the height contract or
 * the measurement generation changes — never per scroll event. That is the
 * whole point: a scroll must cost O(window), not O(rowCount).
 */
export function useListWindow<T>(input: UseListWindowInput<T>): UseListWindowResult<T> {
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(
    input.initialViewportHeightPx ?? 320,
  )

  const mode = input.mode ?? "uniform"
  const rowCount = input.items.length

  // Measurements live in a ref and publish through a generation counter, so a
  // row reporting the SAME height it already had cannot schedule a render.
  //
  // KEYED BY ITEM IDENTITY, NOT BY POSITION. This used to be an array indexed
  // by row number, resized only when the row COUNT changed. Replacing a list
  // with a different list of the same length — a filter swap, a re-sort, a
  // page of a paginated feed, an activity ledger re-derived after a run — kept
  // every measurement and silently attributed row 12's height to whatever item
  // now sat at position 12. The offsets that follow are then wrong for the
  // whole list, so the window mounts the wrong slice and the scrollbar lies.
  //
  // The same `getKey` React keys the rows with keys the heights, so a height
  // can only ever be reused for the item it was measured on. An item that
  // moved keeps its height; an item that is gone takes its height with it.
  const heightsByKeyRef = useRef<Map<string, number>>(new Map())
  const [measurementGeneration, setMeasurementGeneration] = useState(0)

  // Resolved once per items identity, NOT per render: this is O(rowCount), and
  // recomputing it on every scroll tick is exactly the cost this primitive
  // exists to avoid. `getKey` is required to be a pure function of the item,
  // which is already the key contract in `listWindowing.ts`.
  const getKeyRef = useRef(input.getKey)
  getKeyRef.current = input.getKey
  const rowKeys = useMemo(() => {
    if (mode !== "measured") return null
    const seen = new Set<string>()
    return input.items.map((item, index) => {
      let key: string
      try {
        key = getKeyRef.current(item, index)
      } catch {
        key = ""
      }
      // Same two fallbacks as `selectWindowedListRows`, applied over the WHOLE
      // list so a duplicate cannot make two rows share one measurement.
      if (typeof key !== "string" || key.length === 0) key = `#${index}`
      if (seen.has(key)) key = `${key}#${index}`
      seen.add(key)
      return key
    })
  }, [mode, input.items])
  const rowKeysRef = useRef(rowKeys)
  rowKeysRef.current = rowKeys

  // Heights of items that are no longer in the list are dropped here rather
  // than kept forever: an unbounded map on a long-lived feed is a leak, and a
  // returning item is re-measured on its next mount anyway.
  const measuredHeightsPx = useMemo(() => {
    if (!rowKeys) return []
    const retained = new Map<string, number>()
    const heights = rowKeys.map((key) => {
      const height = heightsByKeyRef.current.get(key)
      if (height === undefined) return null
      retained.set(key, height)
      return height
    })
    heightsByKeyRef.current = retained
    return heights
    // `measurementGeneration` stands in for the mutable map: it advances
    // exactly when a height actually changed.
  }, [rowKeys, measurementGeneration])

  const offsetIndex = useMemo(
    () =>
      mode === "measured"
        ? createListOffsetIndex({
            kind: "measured",
            heightsPx: measuredHeightsPx,
            estimatedRowHeightPx: input.rowHeightPx,
            gapPx: input.gapPx,
          })
        : createListOffsetIndex({
            kind: "uniform",
            rowCount,
            rowHeightPx: input.rowHeightPx,
            gapPx: input.gapPx,
          }),
    // `measurementGeneration` is the dependency that stands in for the mutable
    // heights array: it advances exactly when a height actually changed.
    [mode, rowCount, input.rowHeightPx, input.gapPx, measuredHeightsPx, measurementGeneration],
  )

  const window = computeListWindow({
    index: offsetIndex,
    scrollTop,
    viewportHeight,
    overscan: input.overscan,
    threshold: input.threshold,
  })

  const rows = selectWindowedListRows({
    items: input.items,
    window,
    // In measured mode the already-resolved key list is authoritative, so a
    // row's React key and its measurement key can never disagree.
    getKey: rowKeys ? (_item, index) => rowKeys[index] ?? "" : input.getKey,
  })

  const measureRow = useCallback(
    (index: number) => (element: { offsetHeight: number } | null) => {
      if (element === null) return
      const height = element.offsetHeight
      if (!Number.isFinite(height) || height < 0) return
      // The row is identified by WHAT it is, not where it currently sits.
      const key = rowKeysRef.current?.[index]
      if (key === undefined) return
      const previous = heightsByKeyRef.current.get(key)
      // Sub-pixel churn would loop forever; a whole pixel is the smallest
      // difference that can move a row's position.
      if (previous !== undefined && Math.abs(previous - height) < 1) return
      heightsByKeyRef.current.set(key, height)
      setMeasurementGeneration((current) => current + 1)
    },
    [],
  )

  type Viewport = { clientHeight: number; scrollTop?: number }
  const viewportRef = useRef<Viewport | null>(null)
  const viewportObserverRef = useRef<ResizeObserver | null>(null)
  const syncViewport = useCallback((element: Viewport) => {
    if (viewportRef.current !== element) return
    const nextTop = element.scrollTop ?? 0
    if (Number.isFinite(nextTop)) setScrollTop(nextTop)
    if (Number.isFinite(element.clientHeight) && element.clientHeight >= 0) {
      setViewportHeight(element.clientHeight)
    }
  }, [])
  const observeViewport = useCallback(() => {
    viewportObserverRef.current?.disconnect()
    viewportObserverRef.current = null
    const element = viewportRef.current
    if (!element || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => syncViewport(element))
    viewportObserverRef.current = observer
    observer.observe(element as Element)
  }, [syncViewport])
  const attachViewport = useCallback((element: Viewport | null) => {
    if (viewportRef.current === element) return
    viewportObserverRef.current?.disconnect()
    viewportObserverRef.current = null
    viewportRef.current = element
    if (element) {
      syncViewport(element)
      observeViewport()
    }
  }, [observeViewport, syncViewport])
  useEffect(() => {
    observeViewport()
    return () => {
      viewportObserverRef.current?.disconnect()
      viewportObserverRef.current = null
    }
  }, [observeViewport])

  const viewportProps = useMemo(
    () => ({
      onScroll: (event: { currentTarget: { scrollTop: number } }) => {
        if (viewportRef.current && viewportRef.current !== event.currentTarget) return
        setScrollTop(event.currentTarget.scrollTop)
      },
      ref: attachViewport,
    }),
    [attachViewport],
  )

  // Stand in for unmounted rows so the scrollbar represents the whole list.
  const contentProps = useMemo(() => ({
    style: window.windowed
      ? { paddingTop: window.topPadPx, paddingBottom: window.bottomPadPx }
      : undefined,
  }), [window.windowed, window.topPadPx, window.bottomPadPx])

  return { window, rows, offsetIndex, viewportProps, contentProps, measureRow }
}
