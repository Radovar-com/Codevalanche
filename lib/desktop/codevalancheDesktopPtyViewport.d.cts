/**
 * Types for the canonical PTY viewport leaf.
 *
 * The implementation lives in `codevalancheDesktopPtyViewport.cjs` and is shared by
 * the Electron authority leaf and the renderer-safe session model. This
 * declaration must never grow logic of its own.
 */

export declare function clampCodevalancheDesktopPtyViewport(input: {
  cols?: unknown
  rows?: unknown
}): { cols: number; rows: number }

export declare const CODEVALANCHE_DESKTOP_PTY_DEFAULT_COLS: number
export declare const CODEVALANCHE_DESKTOP_PTY_DEFAULT_ROWS: number
export declare const CODEVALANCHE_DESKTOP_PTY_MIN_COLS: number
export declare const CODEVALANCHE_DESKTOP_PTY_MAX_COLS: number
export declare const CODEVALANCHE_DESKTOP_PTY_MIN_ROWS: number
export declare const CODEVALANCHE_DESKTOP_PTY_MAX_ROWS: number
