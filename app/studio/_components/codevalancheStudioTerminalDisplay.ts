/**
 * How the Studio terminal draws, from the ⋮ menu's choices (owner, 14 Oct
 * 2026: "as in Claude's terminal": cursor style, blinking, copy on select and
 * scrollback, applied at once to the terminal on screen).
 *
 * Free of React and of xterm's runtime: the surface folds the result into the
 * options it gives xterm (the constructor and `terminal.options`, which xterm
 * applies in place), and every rule is unit-tested.
 */
import type { CodevalancheTerminalAppearance } from "../../../lib/ui/codevalanche-terminal-appearance.ts"
import type { CodevalancheDesktopTerminalDisplaySettings } from "../../../lib/desktop/settings/index.ts"

export type CodevalancheStudioTerminalOptions = Omit<CodevalancheTerminalAppearance, "cursorStyle" | "cursorInactiveStyle"> & {
  readonly cursorStyle: CodevalancheDesktopTerminalDisplaySettings["cursorStyle"]
  readonly cursorInactiveStyle: "outline" | "bar" | "underline"
  readonly cursorBlink: boolean
  readonly scrollback: number
}

/**
 * The appearance with the person's choices on top. An unfocused block cursor
 * is drawn as an outline (it reads as "not typing here", as in Claude's and
 * VS Code's terminals); a bar or an underline keeps its shape.
 */
export function applyCodevalancheStudioTerminalDisplay(
  appearance: CodevalancheTerminalAppearance,
  display: CodevalancheDesktopTerminalDisplaySettings,
): CodevalancheStudioTerminalOptions {
  return {
    ...appearance,
    cursorStyle: display.cursorStyle,
    cursorInactiveStyle: display.cursorStyle === "block" ? "outline" : display.cursorStyle,
    cursorBlink: display.cursorBlink,
    scrollback: display.scrollbackLines,
  }
}

/** A monospace cell is about this much of the font size wide, and this much tall. */
const CELL_WIDTH_PER_PX = 0.6
const CELL_HEIGHT_PER_PX = 1.2

/**
 * The size a new shell starts at, before a terminal exists to measure it:
 * the visible area divided into cells of the terminal's font. A shell started
 * at 80 columns in a narrower pane prints its first lines (PowerShell's
 * banner, the first prompt) wrapped for a screen it is not shown on. The
 * terminal measures itself once it is open and sends the exact size; this
 * only has to be close. No area to measure keeps the classic 80 × 24.
 */
export function estimateCodevalancheStudioTerminalGeometry(input: {
  readonly width: number
  readonly height: number
  readonly fontSize: number
}): { cols: number; rows: number } {
  const { width, height, fontSize } = input
  if (!(width > 0) || !(height > 0) || !(fontSize > 0)) return { cols: 80, rows: 24 }
  return {
    cols: Math.max(20, Math.floor(width / (fontSize * CELL_WIDTH_PER_PX))),
    rows: Math.max(5, Math.floor(height / (fontSize * CELL_HEIGHT_PER_PX))),
  }
}

/** How long a selection must hold still before it is copied: a drag copies once, at its end. */
export const CODEVALANCHE_STUDIO_TERMINAL_COPY_ON_SELECT_DELAY_MS = 120

/**
 * Copies a terminal selection to the clipboard (Copy on select). Quiet when
 * the clipboard refuses: the selection is still there for Ctrl+C, and a
 * focus-stealing fallback would take the keyboard away from the shell.
 */
export async function copyCodevalancheStudioTerminalSelection(
  text: string,
  clipboard: Pick<Clipboard, "writeText"> | null | undefined = typeof navigator === "undefined" ? null : navigator.clipboard,
): Promise<boolean> {
  if (!text || typeof clipboard?.writeText !== "function") return false
  try {
    await clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
