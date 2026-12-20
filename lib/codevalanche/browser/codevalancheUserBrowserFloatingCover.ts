/**
 * A floating layer over a native Browser page (owner, 14 Oct 2026, EXE
 * 0.2.9416): "with the Browser pane open, the card of a subscription ring opens
 * UNDER the page; on hover it must show on top of whatever is open there".
 *
 * A Browser tab is a native child WINDOW laid over the renderer (D68): nothing
 * drawn in HTML paints above it. A modal already hides it (the obscured
 * observer in `codevalancheUserBrowserContracts.ts`), the problems drawer and
 * the More menu make it yield a strip, but a tooltip, a hover card or a
 * non-modal popover left no mark at all: the ring's card, portalled to the body
 * and opening left from the pane bar, sat under the page.
 *
 * What happens now, for ANY floating layer that shares a pixel with the page:
 *  1. the page is pictured as it is on screen (the shell's own capture of that
 *     tab, the one an agent's `browser_screenshot` uses), while it stays live;
 *  2. the picture is laid in the page's place, under the native window;
 *  3. once it is painted, the native window steps aside (hidden, not moved or
 *     resized: the page neither reloads nor reflows), and the layer is on top
 *     of what looks like the same page, frozen;
 *  4. when the last layer over it closes (after a short grace, so moving from
 *     one tooltip to the next does not blink), the native window comes back
 *     over its picture, and the picture goes a moment later.
 * No picture to be had (an older shell, a refused or slow capture): the page
 * steps aside anyway, blank, because the layer must be on top.
 *
 * Rejected: yielding the overlapped region as the drawer does (the page would
 * reflow on every hover) and hiding the page outright the moment a layer opens
 * (the page would blink to blank under every tooltip).
 */

type Rectangle = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/**
 * The floating layers: every Radix popper (tooltip, hover card, popover,
 * dropdown and context menu, select list), each portalled to the body inside
 * this wrapper, and any other surface that marks itself as one.
 */
export const CODEVALANCHE_USER_BROWSER_FLOATING_LAYER_SELECTOR = "[data-radix-popper-content-wrapper], [data-codevalanche-floating-layer]"

/** A layer and the page must share at least this much in both directions: touching edges are not covering. */
const MIN_COVER_PX = 1

function intersect(left: Rectangle, right: Rectangle): Rectangle | null {
  const x = Math.max(left.x, right.x)
  const y = Math.max(left.y, right.y)
  const width = Math.min(left.x + left.width, right.x + right.width) - x
  const height = Math.min(left.y + left.height, right.y + right.height) - y
  return width > 0 && height > 0 ? { x, y, width, height } : null
}

/** Does any floating layer reach over the page's place? Geometry only: a layer elsewhere changes nothing. */
export function isCodevalancheUserBrowserSurfaceCoveredByFloatingLayer(input: {
  readonly surface: Rectangle | null
  readonly layers: readonly Rectangle[]
}): boolean {
  const surface = input.surface
  if (!surface || !(surface.width > 0 && surface.height > 0)) return false
  return input.layers.some((layer) => {
    if (![layer.x, layer.y, layer.width, layer.height].every(Number.isFinite)) return false
    const shared = intersect(surface, layer)
    return shared !== null && shared.width >= MIN_COVER_PX && shared.height >= MIN_COVER_PX
  })
}

type FloatingLayerElement = {
  getBoundingClientRect: () => Rectangle
  /** Radix hides a popper whose anchor scrolled away with an inline `visibility: hidden`. */
  readonly style?: { readonly visibility?: string }
}

/**
 * Watches the floating layers against one page's place and reports when that
 * changes. At rest it costs one observer of the body's own children (where
 * every portal lands); while any layer is open it follows them frame by frame,
 * because a layer moves as it is positioned and the page may resize under it,
 * and it stops with the last one.
 */
export function observeCodevalancheUserBrowserFloatingLayers(input: {
  readonly document: {
    readonly body: unknown
    querySelectorAll: (selector: string) => ArrayLike<FloatingLayerElement>
  }
  /** The page's placeholder; the native window is laid where it meets its container. */
  readonly surface: {
    getBoundingClientRect: () => Rectangle
    readonly parentElement: { getBoundingClientRect: () => Rectangle } | null
  }
  readonly createMutationObserver: (callback: () => void) => {
    observe: (target: unknown, options: { childList: boolean }) => void
    disconnect: () => void
  } | null
  readonly requestAnimationFrame: (callback: () => void) => number
  readonly cancelAnimationFrame: (frameId: number) => void
  readonly onChange: (covered: boolean) => void
}): () => void {
  let covered = false
  let frameId: number | null = null
  let stopped = false
  const read = () => {
    frameId = null
    if (stopped) return
    const layers = Array.from(input.document.querySelectorAll(CODEVALANCHE_USER_BROWSER_FLOATING_LAYER_SELECTOR))
    const container = input.surface.parentElement?.getBoundingClientRect()
    const own = input.surface.getBoundingClientRect()
    const next = isCodevalancheUserBrowserSurfaceCoveredByFloatingLayer({
      surface: container ? intersect(own, container) : own,
      layers: layers.filter((layer) => layer.style?.visibility !== "hidden").map((layer) => layer.getBoundingClientRect()),
    })
    if (next !== covered) {
      covered = next
      input.onChange(next)
    }
    if (layers.length > 0) schedule()
  }
  const schedule = () => {
    if (stopped || frameId !== null) return
    frameId = input.requestAnimationFrame(read)
  }
  const observer = input.createMutationObserver(schedule)
  observer?.observe(input.document.body, { childList: true })
  read()
  return () => {
    stopped = true
    observer?.disconnect()
    if (frameId !== null) input.cancelAnimationFrame(frameId)
    frameId = null
  }
}

type CodevalancheUserBrowserFloatingCoverPhase =
  /** Nothing over the page. */
  | "idle"
  /** A layer is over it; the page is being pictured and is still live on screen. */
  | "capturing"
  /** Its picture is in its place (and, once painted, the native window has stepped aside). */
  | "frozen"
  /** No picture could be had: the native window stepped aside all the same. */
  | "blank"
  /** The layers are gone: the native window is back over its picture, which goes next. */
  | "releasing"

export type CodevalancheUserBrowserFloatingCoverState = {
  readonly phase: CodevalancheUserBrowserFloatingCoverPhase
  /** The page's picture, laid in its place; null when there is none. */
  readonly frame: string | null
  /** True: the native window is hidden, so the floating layer is seen on top. */
  readonly yieldNative: boolean
  /** How long the picture took, start to ready to paint (milliseconds); null without one. */
  readonly captureMs: number | null
}

export const CODEVALANCHE_USER_BROWSER_FLOATING_COVER_IDLE: CodevalancheUserBrowserFloatingCoverState = Object.freeze({
  phase: "idle",
  frame: null,
  yieldNative: false,
  captureMs: null,
})

export const CODEVALANCHE_USER_BROWSER_FLOATING_COVER_TIMING = Object.freeze({
  /** The longest the layer may wait under the page for its picture; then the page steps aside blank. */
  captureDeadlineMs: 450,
  /** The page stays frozen this long after the last layer closes, in case the next one opens at once. */
  releaseGraceMs: 100,
  /** The picture stays under the native window this long after it is shown again. */
  releaseHoldMs: 300,
})

/**
 * The decision, apart from the DOM and the shell: fed whether a layer covers
 * the page, it says what the page's place shows and whether the native window
 * yields. Only one picture is wanted at a time; one that arrives after its
 * layer is gone is dropped.
 */
export function createCodevalancheUserBrowserFloatingCover(input: {
  /** The page as it is on screen now (a `data:` URL), or null; absent when this shell cannot picture a tab. */
  readonly capture: (() => Promise<string | null>) | null
  /** Resolves once the picture can be painted at once (decoded); a failure counts as no picture. */
  readonly prepareFrame: (frame: string) => Promise<void>
  /** Calls back once what was just rendered has been painted; returns a cancel. */
  readonly afterPaint: (callback: () => void) => () => void
  readonly setTimer: (callback: () => void, ms: number) => unknown
  readonly clearTimer: (timer: unknown) => void
  readonly now: () => number
  readonly onChange: (state: CodevalancheUserBrowserFloatingCoverState) => void
  readonly timing?: Partial<typeof CODEVALANCHE_USER_BROWSER_FLOATING_COVER_TIMING>
}): { setCovered: (covered: boolean) => void; dispose: () => void } {
  const timing = { ...CODEVALANCHE_USER_BROWSER_FLOATING_COVER_TIMING, ...input.timing }
  let state = CODEVALANCHE_USER_BROWSER_FLOATING_COVER_IDLE
  let covered = false
  let disposed = false
  /** Raised whenever what is in flight (a picture, a paint) stops being wanted. */
  let episode = 0
  let deadlineTimer: unknown = null
  let releaseTimer: unknown = null
  let holdTimer: unknown = null
  let cancelPaint: (() => void) | null = null

  const publish = (next: CodevalancheUserBrowserFloatingCoverState) => {
    if (disposed) return
    state = next
    input.onChange(next)
  }
  const clear = (timer: unknown) => {
    if (timer !== null) input.clearTimer(timer)
    return null
  }
  const stopPending = () => {
    deadlineTimer = clear(deadlineTimer)
    cancelPaint?.()
    cancelPaint = null
  }

  function freeze(current: number, frame: string, startedAt: number) {
    const captureMs = Math.max(0, Math.round(input.now() - startedAt))
    // Already blank (the deadline passed): the picture simply fills the hole.
    if (state.yieldNative) {
      publish({ phase: "frozen", frame, yieldNative: true, captureMs })
      return
    }
    // Laid under the live page first; the window steps aside once it is painted.
    publish({ phase: "frozen", frame, yieldNative: false, captureMs })
    cancelPaint = input.afterPaint(() => {
      cancelPaint = null
      if (current === episode) publish({ ...state, yieldNative: true })
    })
  }

  function start() {
    episode += 1
    const current = episode
    stopPending()
    holdTimer = clear(holdTimer)
    if (!input.capture) {
      publish({ phase: "blank", frame: null, yieldNative: true, captureMs: null })
      return
    }
    const startedAt = input.now()
    publish({ phase: "capturing", frame: null, yieldNative: false, captureMs: null })
    deadlineTimer = input.setTimer(() => {
      deadlineTimer = null
      if (current !== episode || state.phase !== "capturing") return
      publish({ phase: "blank", frame: null, yieldNative: true, captureMs: null })
    }, timing.captureDeadlineMs)
    void input.capture()
      .then(async (frame) => {
        if (!frame) return null
        await input.prepareFrame(frame)
        return frame
      })
      .catch(() => null)
      .then((frame) => {
        // A late picture still fills a blank page, the grace after its layer included.
        if (disposed || current !== episode) return
        deadlineTimer = clear(deadlineTimer)
        if (frame) freeze(current, frame, startedAt)
        else if (!state.yieldNative) publish({ phase: "blank", frame: null, yieldNative: true, captureMs: null })
      })
  }

  function release() {
    releaseTimer = null
    episode += 1
    stopPending()
    if (state.frame !== null && state.yieldNative) {
      publish({ ...state, phase: "releasing", yieldNative: false })
      holdTimer = input.setTimer(() => {
        holdTimer = null
        publish(CODEVALANCHE_USER_BROWSER_FLOATING_COVER_IDLE)
      }, timing.releaseHoldMs)
      return
    }
    publish(CODEVALANCHE_USER_BROWSER_FLOATING_COVER_IDLE)
  }

  return {
    setCovered(next) {
      if (disposed || next === covered) return
      covered = next
      if (next) {
        // Back within the grace: the page is still frozen (or still being pictured).
        if (releaseTimer !== null) {
          releaseTimer = clear(releaseTimer)
          return
        }
        start()
        return
      }
      if (state.phase === "idle" || state.phase === "releasing") return
      // The native window never stepped aside: nothing on screen changed, so nothing to wait for.
      if (!state.yieldNative) {
        episode += 1
        stopPending()
        publish(CODEVALANCHE_USER_BROWSER_FLOATING_COVER_IDLE)
        return
      }
      releaseTimer = input.setTimer(release, timing.releaseGraceMs)
    },
    dispose() {
      if (disposed) return
      episode += 1
      stopPending()
      releaseTimer = clear(releaseTimer)
      holdTimer = clear(holdTimer)
      disposed = true
    },
  }
}

/**
 * The picture in the shell's answer to `userBrowser.agent({ action: "screenshot" })`:
 * `{ ok: true, result, screenshot: { mimeType: "image/png", dataBase64 } }`
 * (`desktop/src-tauri/src/window/user_browser_windows/capture.rs`). Anything
 * else, a refusal included, is no picture.
 */
export function readCodevalancheUserBrowserScreenshotFrame(answer: unknown): string | null {
  if (!answer || typeof answer !== "object" || (answer as { ok?: unknown }).ok !== true) return null
  const screenshot = (answer as { screenshot?: unknown }).screenshot
  if (!screenshot || typeof screenshot !== "object") return null
  const { mimeType, dataBase64 } = screenshot as { mimeType?: unknown; dataBase64?: unknown }
  // Every PNG starts with the same eight bytes, which are this in base64.
  if (mimeType !== "image/png" || typeof dataBase64 !== "string" || !dataBase64.startsWith("iVBORw0KGgo")) return null
  return `data:image/png;base64,${dataBase64}`
}

/**
 * Annotation wave 1: the shell's picture of one tab, for a chip. Null on a
 * shell that cannot picture its tabs (no `agent`), or with no workspace.
 */
export function buildCodevalancheUserBrowserTabCapture(
  bridge: object | null | undefined,
  workspaceId: string | null | undefined,
  tabId: string,
  owner?: string | null,
): (() => Promise<string | null>) | null {
  const agent = bridge ? (bridge as { agent?: unknown }).agent : null
  if (typeof agent !== "function" || !workspaceId) return null
  return () => Promise.resolve((agent as (request: Record<string, unknown>) => Promise<unknown>).call(bridge, {
    workspaceId, action: "screenshot", tabId, ...(owner ? { owner } : {}),
  })).then(readCodevalancheUserBrowserScreenshotFrame)
}
