"use client"

import { useEffect, useRef } from "react"

import { readCodevalancheDesktopModeFromGlobal } from "../../../lib/desktop/codevalancheDesktopModeClient.ts"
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

type CodevalancheDesktopMenuShellDoor = (menuId: string) => unknown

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
  return typeof door === "function" ? (door as CodevalancheDesktopMenuShellDoor) : null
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
      try {
        const answer = shellDoor?.(route.menuId) as { catch?: unknown } | undefined
        if (answer && typeof answer.catch === "function") {
          void (answer as Promise<unknown>).catch(() => {})
        }
      } catch {
        // A refused or missing shell action leaves the window as it was.
      }
    }
    window.addEventListener("keydown", handleDesktopMenuKey)
    return () => window.removeEventListener("keydown", handleDesktopMenuKey)
  }, [])
}
