import type { CodevalancheDesktopMode } from "@/lib/desktop/codevalancheDesktopModeClient"

/**
 * WHERE CODEVALANCHE'S OWN CHROME IS DRAWN.
 *
 * Codevalanche renders its identity row, sidebar toggle and history arrows in every
 * surface it runs in — the packaged desktop shell AND a plain browser tab. They
 * were Electron-only by accident of how the desktop shell was built first; a
 * user opening Codevalanche in a browser then lost navigation that has nothing to do
 * with having a native window.
 *
 * The ONE thing that stays native-only is the OS-style menu bar (File / Edit /
 * View / Window …): those entries act on a real application window — quit,
 * zoom, reload the shell — and there is nothing for them to act on in a tab.
 * `isNativeWindow` below is the single door for that distinction, and it is
 * also what reserves the gutters the OS itself paints (macOS traffic lights on
 * the left, Windows caption buttons on the right).
 */
export function shouldPlaceCodevalancheIdentityInSidebar(_mode: CodevalancheDesktopMode): boolean {
  return true
}

export function shouldShowCodevalancheTitleBar(_mode: CodevalancheDesktopMode): boolean {
  return true
}

/** True only where a real OS window exists to host a menu bar and caption buttons. */
export function isNativeCodevalancheWindow(mode: CodevalancheDesktopMode): boolean {
  return mode.enabled && mode.source === "electron"
}
