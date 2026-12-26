import type { Terminal } from "@xterm/xterm"

/** xterm 6 moves half as far per wheel notch as xterm 5 did; 2 brings the old distance back. */
export const CODEVALANCHE_TERMINAL_WHEEL_SENSITIVITY = 2

/**
 * The wheel in a full-screen program that does not read the mouse (less, git
 * log, man). xterm 6 sends it one arrow key per event, however far the wheel
 * turned; this sends one per row travelled, as xterm 5 did.
 */
export function attachCodevalancheTerminalWheel(terminal: Terminal): void {
  let pixels = 0
  terminal.attachCustomWheelEventHandler((event) => {
    if (terminal.buffer.active.type !== "alternate" || terminal.modes.mouseTrackingMode !== "none") return true
    if (event.shiftKey || event.ctrlKey || event.deltaY === 0) return true
    event.preventDefault()
    const row = (terminal.element?.querySelector(".xterm-screen")?.clientHeight ?? 0) / terminal.rows
    if (row <= 0) return false
    pixels += event.deltaMode === 1 ? event.deltaY * row : event.deltaMode === 2 ? event.deltaY * row * terminal.rows : event.deltaY
    const rows = Math.trunc(pixels / row)
    pixels -= rows * row
    if (rows !== 0) {
      const arrow = `\u001b${terminal.modes.applicationCursorKeysMode ? "O" : "["}${rows < 0 ? "A" : "B"}`
      terminal.input(arrow.repeat(Math.abs(rows)), true)
    }
    return false
  })
}
