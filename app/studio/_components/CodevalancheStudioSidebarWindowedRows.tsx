"use client"

import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"

import { cn } from "@/lib/utils"
import type { CodevalancheSidebarRowRegistry } from "./codevalancheStudioSidebarLogicalRows.ts"
import { CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE, CODEVALANCHE_SIDEBAR_ROW_SELECTOR } from "./codevalancheStudioSidebarRovingFocus.ts"
import {
  SIDEBAR_ROW_WINDOW_FALLBACK_GAP_PX,
  SIDEBAR_ROW_WINDOW_FALLBACK_ROW_HEIGHT_PX,
  SIDEBAR_ROW_WINDOW_FALLBACK_VIEWPORT_PX,
  layoutSidebarRowWindow,
  planSidebarRowWindow,
  resolveSidebarRowVisibleSpan,
  stabilizeSidebarRowWindowSpan,
} from "./codevalancheStudioSidebarRowWindow.ts"

/** What the sidebar shell hands every windowed list: the keyboard registry and the rows it must not lose. */
export type CodevalancheStudioSidebarRowWindowContext = {
  registry: CodevalancheSidebarRowRegistry | null
  /** Row ids kept mounted wherever they are: the open conversation and the list's tab stop. */
  keepMountedRowIds: readonly string[]
}

function SidebarWindowRow<T>({ item, index, renderRow }: {
  item: T
  index: number
  renderRow: (item: T, index: number) => ReactNode
}) {
  return renderRow(item, index)
}

const MemoSidebarWindowRow = memo(SidebarWindowRow) as typeof SidebarWindowRow

type View = { first: number; last: number; rowHeightPx: number; gapPx: number; measured?: boolean }

const SCROLLER_SELECTOR = "[data-sidebar-reorder-scope]"
const GAP_ATTRIBUTE = "data-sidebar-row-window-gap"

const INITIAL_VIEW: View = {
  measured: true,
  first: 0,
  last: Math.floor(SIDEBAR_ROW_WINDOW_FALLBACK_VIEWPORT_PX / (SIDEBAR_ROW_WINDOW_FALLBACK_ROW_HEIGHT_PX + SIDEBAR_ROW_WINDOW_FALLBACK_GAP_PX)),
  rowHeightPx: SIDEBAR_ROW_WINDOW_FALLBACK_ROW_HEIGHT_PX,
  gapPx: SIDEBAR_ROW_WINDOW_FALLBACK_GAP_PX,
}

function findScroller(container: HTMLElement): HTMLElement | null {
  const named = container.closest<HTMLElement>(SCROLLER_SELECTOR)
  if (named) return named
  for (let node = container.parentElement; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY
    if (overflowY === "auto" || overflowY === "scroll") return node
  }
  return null
}

function sameView(left: View, right: View): boolean {
  return left.measured === right.measured && left.first === right.first && left.last === right.last
    && Math.abs(left.rowHeightPx - right.rowHeightPx) < 0.01 && Math.abs(left.gapPx - right.gapPx) < 0.01
}

/**
 * The geometry that is really on screen: the list's place in its scroller, the scroller's viewport, and the
 * height of and gap between the rows that are mounted. A value that cannot be read (a hidden sidebar answers
 * 0 for every size) keeps what was known before it; the arithmetic then falls back, it never empties the list.
 */
function measureView(container: HTMLElement, scroller: HTMLElement, previous: View, stabilize: boolean): View {
  const scrollerRect = scroller.getBoundingClientRect()
  const listRect = container.getBoundingClientRect()
  const rows = Array.from(container.children).filter((child) => !child.hasAttribute(GAP_ATTRIBUTE))
  const firstRect = rows[0]?.getBoundingClientRect()
  let rowHeightPx = firstRect && firstRect.height > 0 ? firstRect.height : previous.rowHeightPx
  let gapPx = previous.gapPx
  // The gap is read between two rows that touch (no spacer between them): the layout mechanism is not assumed.
  for (let index = 0; index + 1 < container.children.length; index += 1) {
    const upper = container.children[index]
    const lower = container.children[index + 1]
    if (!upper || !lower || upper.hasAttribute(GAP_ATTRIBUTE) || lower.hasAttribute(GAP_ATTRIBUTE)) continue
    const upperRect = upper.getBoundingClientRect()
    const lowerRect = lower.getBoundingClientRect()
    if (upperRect.height > 0 && lowerRect.height > 0) {
      rowHeightPx = upperRect.height
      gapPx = Math.max(0, lowerRect.top - upperRect.bottom)
    }
    break
  }
  const span = resolveSidebarRowVisibleSpan({
    rowHeightPx,
    gapPx,
    listTopPx: listRect.top - (scrollerRect.top + scroller.clientTop) + scroller.scrollTop,
    scrollTopPx: scroller.scrollTop,
    // Never taller than the window: a scroller that is not really constrained grows with the rows it mounts, and a
    // viewport that grows with the rows mounted would mount more rows until it mounted them all (and exceed React's
    // nested-update limit on the way). A hidden sidebar reads 0 and falls back rather than mounting everything.
    viewportHeightPx: Math.min(scroller.clientHeight, window.innerHeight > 0 ? window.innerHeight : Number.POSITIVE_INFINITY),
  })
  const stableSpan = stabilize ? stabilizeSidebarRowWindowSpan(span, Number(container.getAttribute("data-total-rows"))) : span
  return { ...stableSpan, rowHeightPx, gapPx, measured: true }
}

function rowIdOfEvent(container: HTMLElement, target: EventTarget | null): string | null {
  let node = target instanceof Element ? target : null
  while (node && node.parentElement !== container) node = node.parentElement
  return node?.querySelector(CODEVALANCHE_SIDEBAR_ROW_SELECTOR)?.getAttribute(CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE) ?? null
}

function findRowElement(container: HTMLElement, rowId: string): HTMLElement | null {
  for (const row of Array.from(container.querySelectorAll<HTMLElement>(CODEVALANCHE_SIDEBAR_ROW_SELECTOR))) {
    if (row.getAttribute(CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE) === rowId) return row
  }
  return null
}

/**
 * A stack of sidebar rows that mounts only the rows near the viewport once the list is long
 * (see codevalancheStudioSidebarRowWindow.ts for the contract and the measured reason).
 *
 * Up to the threshold it renders exactly the rows it is given, in a stack with the same gap as before.
 * Past it, the rows that intersect the sidebar's scroll viewport (plus overscan) are mounted and spacers of
 * the exact missing height stand in for the rest. Every row stays reachable: by scrolling, because the
 * spacers keep the scroll height; and by keyboard, because the list registers its row ids with the shell's
 * registry so ArrowDown / Home / End can cross into rows that are not mounted yet and mount the one they land on.
 */
export function CodevalancheStudioSidebarWindowedRows<T>(input: {
  /** Names this list in the registry and on its container; unique among the sidebar's lists. */
  listKey: string
  items: readonly T[]
  /** Unique within the list: the React key and the identity a row keeps while it moves between runs. */
  getKey: (item: T) => string
  /** The value of the row attribute the keyboard finds the row by (the conversation id). */
  getRowId: (item: T) => string
  renderRow: (item: T, index: number) => ReactNode
  rowWindow?: CodevalancheStudioSidebarRowWindowContext
  /** Item keys kept mounted (a row being dragged). */
  keepKeys?: readonly string[]
  className?: string
  testId?: string
  /** Optional lower threshold for many adjacent folders; measures two probe rows before overscan. */
  threshold?: number
  /** Variable-height cards cannot use the uniform-row spacer calculation. */
  disableWindowing?: boolean
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<View>(() => input.threshold !== undefined ? { ...INITIAL_VIEW, last: 1, measured: false } : INITIAL_VIEW)
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null)
  const [draggedRowId, setDraggedRowId] = useState<string | null>(null)
  const [revealRowId, setRevealRowId] = useState<string | null>(null)
  const latest = useRef(input)
  latest.current = input

  const { items } = input
  const rowCount = items.length
  const firstPlan = planSidebarRowWindow({ rowCount, span: view, threshold: input.disableWindowing ? rowCount : input.threshold, overscan: view.measured === false ? 0 : undefined })
  const engaged = firstPlan.engaged

  let plan = firstPlan
  if (engaged) {
    const keepIds = new Set<string>(input.rowWindow?.keepMountedRowIds ?? [])
    if (focusedRowId !== null) keepIds.add(focusedRowId)
    if (draggedRowId !== null) keepIds.add(draggedRowId)
    if (revealRowId !== null) keepIds.add(revealRowId)
    const keepKeys = new Set<string>(input.keepKeys ?? [])
    const keepIndices: number[] = []
    if (keepIds.size > 0 || keepKeys.size > 0) {
      items.forEach((item, index) => {
        if (keepIds.has(input.getRowId(item)) || keepKeys.has(input.getKey(item))) keepIndices.push(index)
      })
    }
    plan = planSidebarRowWindow({ rowCount, span: view, keepIndices, threshold: input.threshold, overscan: view.measured === false ? 0 : undefined })
  }
  const children = layoutSidebarRowWindow({ rowCount, plan, rowHeightPx: view.rowHeightPx, gapPx: view.gapPx })

  const viewRef = useRef(view)
  viewRef.current = view
  /** Reads the DOM (never inside a state updater) and publishes the view only when it moved. */
  const syncView = (container: HTMLElement, scroller: HTMLElement) => {
    const next = measureView(container, scroller, viewRef.current, latest.current.threshold !== undefined)
    setView((previous) => (sameView(previous, next) ? previous : next))
  }

  // Measure what is really on screen after every commit; a view that did not change costs no render.
  useLayoutEffect(() => {
    if (!engaged) return
    const container = containerRef.current
    const scroller = container && findScroller(container)
    if (container && scroller) syncView(container, scroller)
  })

  // Scrolling, resizing and CSS transitions move rows under the viewport without rendering this list.
  useEffect(() => {
    if (!engaged) return
    const container = containerRef.current
    const scroller = container && findScroller(container)
    if (!container || !scroller) return
    const update = () => syncView(container, scroller)
    scroller.addEventListener("scroll", update, { passive: true })
    scroller.addEventListener("transitionend", update)
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update)
    observer?.observe(scroller)
    observer?.observe(container)
    return () => {
      scroller.removeEventListener("scroll", update)
      scroller.removeEventListener("transitionend", update)
      observer?.disconnect()
    }
  }, [engaged])

  // Tell the shell which rows exist, so the arrow keys can cross into the ones that are not mounted.
  const registry = input.rowWindow?.registry ?? null
  useLayoutEffect(() => {
    if (!registry) return
    return registry.register(input.listKey, {
      rowIds: () => latest.current.items.map((item) => latest.current.getRowId(item)),
      reveal: (rowId) => setRevealRowId(rowId),
    })
  }, [registry, input.listKey])

  // A reveal was asked for: the row is mounted by now (it is kept while revealing); focus it, then let go.
  useLayoutEffect(() => {
    if (revealRowId === null) return
    const container = containerRef.current
    const row = container && findRowElement(container, revealRowId)
    row?.focus()
    setRevealRowId(null)
  })

  return (
    <div
      ref={containerRef}
      data-sidebar-row-window={input.listKey}
      data-testid={input.testId}
      data-windowed={engaged ? "true" : "false"}
      data-total-rows={rowCount}
      // The spacers keep the scroll height exact; the browser must not "fix" the scroll position around them.
      style={engaged ? { overflowAnchor: "none" } : undefined}
      className={cn("space-y-1", input.className)}
      onFocus={engaged ? (event) => {
        const id = rowIdOfEvent(event.currentTarget, event.target)
        setFocusedRowId((current) => (current === id ? current : id))
      } : undefined}
      onBlur={engaged ? (event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocusedRowId(null)
      } : undefined}
      // A native (HTML5) drag, as the Group view's rows use, is cancelled by the browser if its source leaves the DOM.
      onDragStart={engaged ? (event) => setDraggedRowId(rowIdOfEvent(event.currentTarget, event.target)) : undefined}
      onDragEnd={engaged ? () => setDraggedRowId(null) : undefined}
    >
      {children.map((child) => child.kind === "spacer"
        // Keyed by the row that follows it (see SidebarRowWindowChild): a spacer must never make a surviving row jump.
        ? <div key={child.beforeIndex === null ? "gap:end" : `gap:before:${input.getKey(items[child.beforeIndex] as T)}`} aria-hidden data-sidebar-row-window-gap="" style={{ height: child.heightPx }} />
        : input.threshold !== undefined
          ? <MemoSidebarWindowRow key={input.getKey(items[child.index] as T)} item={items[child.index] as T} index={child.index} renderRow={input.renderRow} />
          : <Fragment key={input.getKey(items[child.index] as T)}>{input.renderRow(items[child.index] as T, child.index)}</Fragment>)}
    </div>
  )
}
