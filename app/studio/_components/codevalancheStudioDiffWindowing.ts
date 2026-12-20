// Shared presentation behavior for windowed diff rendering. Window math owns
// no truth: it only decides which already-projected rows are mounted. The copy
// controller owns one ephemeral keyboard gesture and always reads complete
// text supplied by the mounted surface rather than reconstructing from DOM.
// Invalid geometry falls back to rendering every row so a windowing bug can
// never hide diff content from review.

export const CODEVALANCHE_STUDIO_DIFF_WINDOW_THRESHOLD = 160
export const CODEVALANCHE_STUDIO_DIFF_ROW_HEIGHT = 20
const CODEVALANCHE_STUDIO_DIFF_OVERSCAN = 12

export type CodevalancheStudioDiffWindow = {
  windowed: boolean
  start: number
  end: number
  topPadPx: number
  bottomPadPx: number
}

export type CodevalancheStudioHunkRowNumbers = {
  oldLine: number | null
  newLine: number | null
}

export function resolveCodevalancheStudioDiffSelectAllWithinViewport(
  eventWithinViewport: boolean,
  lastPointerWithinViewport: boolean,
  isTextEditingTarget: boolean,
): boolean {
  return !isTextEditingTarget && (eventWithinViewport || lastPointerWithinViewport)
}

export function resolveCodevalancheStudioDiffSelectAllArmed(
  previous: boolean,
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">,
  isWithinDiffViewport: boolean,
): boolean {
  const key = event.key.toLowerCase()
  const hasShortcutModifier = event.metaKey || event.ctrlKey

  if (hasShortcutModifier && !event.altKey && key === "a") {
    return isWithinDiffViewport
  }
  if (hasShortcutModifier && !event.altKey && key === "c") {
    return previous
  }
  if (key === "meta" || key === "control" || key === "shift" || key === "alt") {
    return previous
  }
  return false
}

export function buildCodevalancheStudioCompleteHunkClipboardText(input: {
  header: string
  lines: ReadonlyArray<{ type: "context" | "add" | "remove"; value: string }>
  truncated: boolean
}): string | null {
  if (input.truncated || input.lines.length === 0) return null
  const rows = input.lines.map((line) => {
    if (line.type === "add") return `+${line.value}`
    if (line.type === "remove") return `-${line.value}`
    return ` ${line.value}`
  })
  return `${input.header}\n${rows.join("\n")}\n`
}

export function createCodevalancheStudioVirtualizedDiffCopyController(input: {
  viewport: HTMLElement
  copyText: string | null
}): () => void {
  const ownerDocument = input.viewport.ownerDocument
  let selectAllArmed = false
  let lastPointerWithinViewport = false

  const eventWithinViewport = (event: Event) => event.composedPath().includes(input.viewport)
  const isTextEditingEvent = (event: Event) => event.composedPath().some((target) => (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLElement && (
      target.isContentEditable ||
      target.getAttribute("role") === "textbox"
    )
  ))

  const handleKeyDown = (event: KeyboardEvent) => {
    const withinViewport = input.copyText !== null && resolveCodevalancheStudioDiffSelectAllWithinViewport(
      eventWithinViewport(event),
      lastPointerWithinViewport,
      isTextEditingEvent(event),
    )
    selectAllArmed = resolveCodevalancheStudioDiffSelectAllArmed(selectAllArmed, event, withinViewport)
  }
  const handlePointerDown = (event: PointerEvent) => {
    selectAllArmed = false
    lastPointerWithinViewport = eventWithinViewport(event) && !isTextEditingEvent(event)
  }
  const handleFocusIn = (event: FocusEvent) => {
    if (eventWithinViewport(event) && !isTextEditingEvent(event)) return
    selectAllArmed = false
    lastPointerWithinViewport = false
  }
  const handleCopy = (event: ClipboardEvent) => {
    if (!selectAllArmed) return
    selectAllArmed = false
    if (input.copyText === null || !event.clipboardData) return
    event.preventDefault()
    event.clipboardData.setData("text/plain", input.copyText)
  }

  ownerDocument.addEventListener("keydown", handleKeyDown, true)
  ownerDocument.addEventListener("pointerdown", handlePointerDown, true)
  ownerDocument.addEventListener("focusin", handleFocusIn, true)
  ownerDocument.addEventListener("copy", handleCopy, true)
  return () => {
    selectAllArmed = false
    lastPointerWithinViewport = false
    ownerDocument.removeEventListener("keydown", handleKeyDown, true)
    ownerDocument.removeEventListener("pointerdown", handlePointerDown, true)
    ownerDocument.removeEventListener("focusin", handleFocusIn, true)
    ownerDocument.removeEventListener("copy", handleCopy, true)
  }
}

// Walks a hunk's rows once and assigns exact old/new line numbers from the
// hunk's real file ranges: context/remove advance the old counter,
// context/add advance the new counter. Pure presentation math.
export function computeCodevalancheStudioHunkRowNumbers(input: {
  oldStart: number
  newStart: number
  lines: ReadonlyArray<{ type: "context" | "add" | "remove"; value: string }>
}): CodevalancheStudioHunkRowNumbers[] {
  let oldLine = Math.max(0, input.oldStart)
  let newLine = Math.max(0, input.newStart)
  return input.lines.map((line) => {
    const row: CodevalancheStudioHunkRowNumbers = {
      oldLine: line.type === "add" ? null : oldLine,
      newLine: line.type === "remove" ? null : newLine,
    }
    if (line.type !== "add") oldLine += 1
    if (line.type !== "remove") newLine += 1
    return row
  })
}

export function computeCodevalancheStudioDiffWindow(input: {
  rowCount: number
  scrollTop: number
  viewportHeight: number
  rowHeight?: number
  overscan?: number
}): CodevalancheStudioDiffWindow {
  const rowCount = Number.isInteger(input.rowCount) && input.rowCount >= 0 ? input.rowCount : 0
  const rowHeight = input.rowHeight ?? CODEVALANCHE_STUDIO_DIFF_ROW_HEIGHT
  const overscan = input.overscan ?? CODEVALANCHE_STUDIO_DIFF_OVERSCAN

  const fullRender: CodevalancheStudioDiffWindow = {
    windowed: false,
    start: 0,
    end: rowCount,
    topPadPx: 0,
    bottomPadPx: 0,
  }
  if (rowCount <= CODEVALANCHE_STUDIO_DIFF_WINDOW_THRESHOLD) {
    return fullRender
  }
  if (
    !Number.isFinite(input.scrollTop) ||
    !Number.isFinite(input.viewportHeight) ||
    input.viewportHeight <= 0 ||
    !Number.isFinite(rowHeight) ||
    rowHeight <= 0 ||
    !Number.isInteger(overscan) ||
    overscan < 0
  ) {
    return fullRender
  }

  const maxScrollTop = Math.max(0, rowCount * rowHeight - input.viewportHeight)
  const scrollTop = Math.min(Math.max(0, input.scrollTop), maxScrollTop)
  const firstVisible = Math.floor(scrollTop / rowHeight)
  const visibleCount = Math.ceil(input.viewportHeight / rowHeight)
  const start = Math.max(0, firstVisible - overscan)
  const end = Math.min(rowCount, firstVisible + visibleCount + overscan)

  return {
    windowed: true,
    start,
    end,
    topPadPx: start * rowHeight,
    bottomPadPx: (rowCount - end) * rowHeight,
  }
}

/**
 * The whole viewport a windowed hunk body needs for one paint.
 *
 * `rowNumbers` is indexed by ABSOLUTE row index, not by position in the
 * window, so the slice a caller mounts still reads its numbers with
 * `rowNumbers[window.start + sliceIndex]`.
 */
type CodevalancheStudioDiffViewport = {
  window: CodevalancheStudioDiffWindow
  rowNumbers: ReadonlyArray<CodevalancheStudioHunkRowNumbers>
  /** Character width of the line-number gutter, from the largest number shown. */
  gutterWidth: number
}

type CodevalancheStudioDiffViewportInput = {
  lines: ReadonlyArray<{ type: "context" | "add" | "remove"; value: string }>
  oldStart: number
  newStart: number
  scrollTop: number
  viewportHeight: number
}

export type CodevalancheStudioDiffViewportMemo = {
  read(input: CodevalancheStudioDiffViewportInput): CodevalancheStudioDiffViewport
  /**
   * How many times the O(rowCount) row-number walk actually ran. Scrolling a
   * hunk must never advance this: the numbers depend on the hunk, not on the
   * scroll position. This is the diagnostic the memoization test asserts on,
   * because "returned an equal value" and "did not recompute" are different
   * claims and only the second one is the point.
   */
  readonly rowNumberComputations: number
  /** How many times the O(1) window math ran. Scrolling SHOULD advance this. */
  readonly windowComputations: number
}

function computeCodevalancheStudioDiffGutterWidth(input: {
  rowCount: number
  oldStart: number
  newStart: number
}): number {
  return String(
    Math.max(input.oldStart + input.rowCount, input.newStart + input.rowCount),
  ).length
}

/**
 * One-slot memo for a single hunk body's viewport.
 *
 * MEASURED, not assumed (node, 2026-08-07, pure-function cost only, no
 * renderer): on a 900-row hunk with a 240px viewport, one scroll tick spends
 * 0.00629 ms in `computeCodevalancheStudioHunkRowNumbers` against 0.00003 ms in
 * `computeCodevalancheStudioDiffWindow` and 0.00002 ms in the window `slice` —
 * the row-number walk is 99.3% of the per-scroll math and allocates 900
 * objects plus an array (42.7 KiB retained per tick) while only 36 rows are
 * mounted. The CPU total is small (0.46 ms per 60-event flick); the reason to
 * memoize is that this is the ONE term that grows with hunk size while
 * everything else in the path is O(1) or O(window), so the cost windowing was
 * added to remove was still being paid in full on every scroll event.
 *
 * The window itself is deliberately NOT cached across scroll positions — it is
 * O(1) and its whole job is to change when the scroll changes. It is cached
 * only against an IDENTICAL scroll position, so a re-render that does not move
 * the viewport hands React the same object reference back.
 */
export function createCodevalancheStudioDiffViewportMemo(): CodevalancheStudioDiffViewportMemo {
  // Keyed on the `lines` REFERENCE, not its contents: the projection upstream
  // mints one array per read model, so reference identity is exactly "the same
  // hunk". A structural compare here would reintroduce the O(rowCount) walk
  // this memo exists to remove.
  let rowNumbersKey: {
    lines: ReadonlyArray<unknown>
    oldStart: number
    newStart: number
  } | null = null
  let rowNumbersValue: ReadonlyArray<CodevalancheStudioHunkRowNumbers> = []
  let gutterWidthValue = 1

  let windowKey: { rowCount: number; scrollTop: number; viewportHeight: number } | null = null
  let windowValue: CodevalancheStudioDiffWindow | null = null

  let rowNumberComputations = 0
  let windowComputations = 0

  return {
    read(input: CodevalancheStudioDiffViewportInput): CodevalancheStudioDiffViewport {
      if (
        rowNumbersKey === null ||
        rowNumbersKey.lines !== input.lines ||
        rowNumbersKey.oldStart !== input.oldStart ||
        rowNumbersKey.newStart !== input.newStart
      ) {
        rowNumberComputations += 1
        rowNumbersValue = computeCodevalancheStudioHunkRowNumbers({
          oldStart: input.oldStart,
          newStart: input.newStart,
          lines: input.lines,
        })
        gutterWidthValue = computeCodevalancheStudioDiffGutterWidth({
          rowCount: input.lines.length,
          oldStart: input.oldStart,
          newStart: input.newStart,
        })
        rowNumbersKey = {
          lines: input.lines,
          oldStart: input.oldStart,
          newStart: input.newStart,
        }
      }

      const rowCount = input.lines.length
      if (
        windowKey === null ||
        windowValue === null ||
        windowKey.rowCount !== rowCount ||
        !Object.is(windowKey.scrollTop, input.scrollTop) ||
        !Object.is(windowKey.viewportHeight, input.viewportHeight)
      ) {
        windowComputations += 1
        windowValue = computeCodevalancheStudioDiffWindow({
          rowCount,
          scrollTop: input.scrollTop,
          viewportHeight: input.viewportHeight,
        })
        windowKey = {
          rowCount,
          scrollTop: input.scrollTop,
          viewportHeight: input.viewportHeight,
        }
      }

      return {
        window: windowValue,
        rowNumbers: rowNumbersValue,
        gutterWidth: gutterWidthValue,
      }
    },
    get rowNumberComputations(): number {
      return rowNumberComputations
    },
    get windowComputations(): number {
      return windowComputations
    },
  }
}
