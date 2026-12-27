"use client"

import { useEffect, useRef } from "react"

import { invokeMenuShellAction } from "../../../lib/generated/contracts/desktop-host/index.ts"
import { readCodevalancheDesktopModeFromGlobal } from "../../../lib/desktop/codevalancheDesktopModeClient.ts"
import { CODEVALANCHE_FRAME_WHEEL_ZOOM_MESSAGE } from "../../../lib/desktop/codevalancheDesktopLiveVisualFrame.ts"
import {
  buildCodevalancheKeyboardContext,
  type CodevalancheKeyboardKeymap,
} from "../../../lib/ui/keyboard-keymap.ts"
import {
  classifyCodevalancheKeyboardTarget,
  listCodevalancheKeyboardShortcutsForDeveloperTools,
  readCodevalancheDesktopDeveloperToolsAvailable,
  resolveCodevalancheDesktopMenuKeyRoute,
  resolveCodevalancheDesktopMenuKeyRouting,
  type CodevalancheDesktopMenuKeyRouting,
} from "../../../lib/ui/keyboard-desktop-menu.ts"
import {
  CODEVALANCHE_KEYBOARD_SHORTCUTS,
  resolveCodevalancheKeyboardPlatform,
} from "../../../lib/ui/keyboard-shortcuts.ts"

type CodevalancheDesktopMenuShellDoor = (menuId: string) => ReturnType<typeof invokeMenuShellAction>

type CodevalancheDesktopMenuKeyboardGlobal = Parameters<typeof readCodevalancheDesktopModeFromGlobal>[0] & {
  codevalancheDesktop?: { windowControls?: { runMenuShellAction?: unknown } }
}

function readKeyboardPlatform(globalLike: CodevalancheDesktopMenuKeyboardGlobal) {
  const navigatorLike = globalLike?.navigator
  return resolveCodevalancheKeyboardPlatform({
    platform: typeof navigatorLike?.platform === "string" ? navigatorLike.platform : null,
    userAgent: typeof navigatorLike?.userAgent === "string" ? navigatorLike.userAgent : null,
  })
}

function readDesktopMenuKeyEnvironment(globalLike: CodevalancheDesktopMenuKeyboardGlobal) {
  const mode = readCodevalancheDesktopModeFromGlobal(globalLike)
  const routing = resolveCodevalancheDesktopMenuKeyRouting({
    desktopEnabled: mode.enabled,
    desktopPlatform: mode.platform ?? null,
    keyboardPlatform: readKeyboardPlatform(globalLike),
  })
  return { routing, desktopPlatform: mode.platform ?? null }
}

/** Who answers the desktop-menu rows in THIS window. See the lib module. */
export function readCodevalancheDesktopMenuKeyRouting(
  globalLike: CodevalancheDesktopMenuKeyboardGlobal = globalThis as CodevalancheDesktopMenuKeyboardGlobal,
): CodevalancheDesktopMenuKeyRouting {
  return readDesktopMenuKeyEnvironment(globalLike).routing
}

function readShellDoor(globalLike: CodevalancheDesktopMenuKeyboardGlobal): CodevalancheDesktopMenuShellDoor | null {
  const door = globalLike?.codevalancheDesktop?.windowControls?.runMenuShellAction
  return typeof door === "function" ? menuId => invokeMenuShellAction(menuId, value => door(value)) : null
}

function runShellAction(door: CodevalancheDesktopMenuShellDoor | null, menuId: string): void {
  // A refused or missing shell action leaves the window as it was.
  void Promise.resolve().then(() => door?.(menuId)).catch(() => {})
}

/** Nearly the 120 one notch of a mouse wheel reports, to absorb rounding. */
const WHEEL_NOTCH = 100
let wheelTravel = 0

/**
 * Ctrl+wheel, in `wheelDeltaY` units (up is positive): one zoom step for each
 * notch, through the same shell action as the keyboard. A trackpad pinch sends
 * many small amounts, which add up to a notch.
 */
export function zoomCodevalancheWindowByWheel(delta: number): void {
  if (!Number.isFinite(delta) || delta === 0) return
  if (Math.sign(delta) !== Math.sign(wheelTravel)) wheelTravel = 0
  // WebView2 divides the notch by the zoom (120 is 60 at 200%). The window's
  // outer width is not zoomed, so the two widths give the zoom back.
  wheelTravel += delta * Math.max(1, window.outerWidth / window.innerWidth || 1)
  if (Math.abs(wheelTravel) < WHEEL_NOTCH) return
  const menuId = wheelTravel > 0 ? "menu-zoom-in" : "menu-zoom-out"
  wheelTravel = 0
  runShellAction(readShellDoor(window as unknown as CodevalancheDesktopMenuKeyboardGlobal), menuId)
}

/**
 * Ctrl+wheel inside a preview, a video or a chat drawing, posted by the frame
 * itself (the shell's frame_wheel_zoom.js). Only the frame under the pointer,
 * or one nested in it, is heard, and for one notch at most.
 */
function readCodevalancheFrameWheelZoom(event: MessageEvent): number | null {
  const data = event.data as { type?: unknown; delta?: unknown } | null
  if (!data || typeof data !== "object" || data.type !== CODEVALANCHE_FRAME_WHEEL_ZOOM_MESSAGE
    || typeof data.delta !== "number" || !Number.isFinite(data.delta)) return null
  const hovered = document.querySelector<HTMLIFrameElement>("iframe:hover")
  if (!hovered?.contentWindow || hovered.closest("[data-own-wheel-zoom]")) return null
  let source = event.source as Window | null
  while (source && source !== hovered.contentWindow && source.parent !== source) source = source.parent
  return source === hovered.contentWindow ? Math.max(-120, Math.min(120, data.delta)) : null
}

/**
 * Ctrl+wheel zooms the whole window. Capture phase, so a surface that scrolls
 * on every wheel (the terminal, the page board) does not scroll as well; one
 * that zooms its own content (the board) is marked `data-own-wheel-zoom` and
 * keeps it. Page frames forward theirs (CodevalancheStudioPageFrame).
 */
export function useCodevalancheWheelZoom(): void {
  useEffect(() => {
    const globalLike = window as unknown as CodevalancheDesktopMenuKeyboardGlobal
    const { desktopPlatform } = readDesktopMenuKeyEnvironment(globalLike)
    // Chromium never scrolls on Ctrl+wheel, so the listener can stay passive
    // there and leave ordinary scrolling off the main thread.
    const passive = desktopPlatform === "windows"
    function handleWheel(event: WheelEvent) {
      if (!event.ctrlKey || !readShellDoor(globalLike)) return
      if (event.target instanceof Element && event.target.closest("[data-own-wheel-zoom]")) return
      if (!passive) event.preventDefault()
      event.stopPropagation()
      zoomCodevalancheWindowByWheel((event as WheelEvent & { wheelDeltaY: number }).wheelDeltaY)
    }
    function handleFrameWheel(event: MessageEvent) {
      const delta = readCodevalancheFrameWheelZoom(event)
      if (delta !== null) zoomCodevalancheWindowByWheel(delta)
    }
    window.addEventListener("wheel", handleWheel, { capture: true, passive })
    window.addEventListener("message", handleFrameWheel)
    return () => {
      window.removeEventListener("wheel", handleWheel, { capture: true })
      window.removeEventListener("message", handleFrameWheel)
    }
  }, [])
}

/**
 * THE DESKTOP-MENU KEYBOARD DOOR.
 *
 * Where the shell builds no native menu (Windows), this is what answers the
 * "Desktop app" shortcut rows: the chord comes from the registry plus the
 * person's keymap through the one matcher, and the row runs what its native
 * menu item runs -- a Studio action through `menuActionRef` (the shell's
 * `handleCodevalancheDesktopMenuAction`, the same handler the native menu's
 * IPC subscription reaches), or a shell action through
 * `windowControls.runMenuShellAction`. On macOS the native menu keeps the rows
 * and this door does nothing; in a browser tab there is nothing to answer.
 *
 * A window `keydown` listener in the bubble phase, on purpose: every focused
 * surface sees the key first, and one that handled it (`preventDefault`) or
 * stopped it (xterm stops every key it sends to the shell) keeps it.
 *
 * ONE registration for the life of the component. The keymap, the panel state
 * and the handler are read through a ref refreshed every render, so a rebind
 * lands on the next keypress without re-registering the listener.
 */
export function useCodevalancheDesktopMenuKeyboard(input: {
  readonly keymap: CodevalancheKeyboardKeymap
  readonly sidePanelOpen: boolean
  readonly paletteOpen: boolean
  readonly menuActionRef: { readonly current: (action: string) => void }
}): void {
  const latest = useRef(input)
  useEffect(() => {
    latest.current = input
  })

  useEffect(() => {
    if (typeof window === "undefined") return undefined
    function handleDesktopMenuKey(event: KeyboardEvent) {
      const globalLike = window as unknown as CodevalancheDesktopMenuKeyboardGlobal
      const environment = readDesktopMenuKeyEnvironment(globalLike)
      if (environment.routing !== "renderer") return
      const current = latest.current
      const shellDoor = readShellDoor(globalLike)
      const route = resolveCodevalancheDesktopMenuKeyRoute({
        event,
        keymap: current.keymap,
        platform: readKeyboardPlatform(globalLike),
        context: buildCodevalancheKeyboardContext({
          activeElement: document.activeElement,
          sidePanelOpen: current.sidePanelOpen,
          paletteOpen: current.paletteOpen,
        }),
        routing: environment.routing,
        target: classifyCodevalancheKeyboardTarget(event.target),
        shellActionsAvailable: shellDoor !== null,
        // xterm leaves Ctrl+Alt to the keyboard layout (AltGr) on Windows only.
        ctrlAltIsAltGraph: environment.desktopPlatform !== "linux",
        // Lot F — F3 (D-2): a build without developer tools does not claim their chord.
        rows: listCodevalancheKeyboardShortcutsForDeveloperTools(
          CODEVALANCHE_KEYBOARD_SHORTCUTS,
          readCodevalancheDesktopDeveloperToolsAvailable(globalLike),
        ),
      })
      if (!route) return
      // Claimed: the WebView's own meaning of the chord (Ctrl+R reloading the
      // whole Studio, Ctrl+F opening the page finder) must not run as well.
      event.preventDefault()
      if (route.kind === "studio") {
        current.menuActionRef.current(route.action)
        return
      }
      runShellAction(shellDoor, route.menuId)
    }
    window.addEventListener("keydown", handleDesktopMenuKey)
    return () => window.removeEventListener("keydown", handleDesktopMenuKey)
  }, [])
}
