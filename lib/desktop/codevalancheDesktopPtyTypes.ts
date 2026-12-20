/**
 * Codevalanche Desktop - shared interactive PTY session vocabulary.
 *
 * Renderer-safe by construction: types and constants only, no Node builtins
 * and no native imports. The native PTY implementation stays behind the
 * Electron main-process boundary; the renderer only ever sees these shapes.
 */

import type { CodevalancheDesktopPtyOwner } from "./codevalancheDesktopPtyOwner.cjs"
import type { CodevalancheDesktopShellKind } from "./codevalancheDesktopTerminalTypes.ts"

export type { CodevalancheDesktopShellKind } from "./codevalancheDesktopTerminalTypes.ts"

/**
 * Ownership vocabulary comes from the canonical leaf, re-exported rather than
 * re-declared: the host stamps with the same definitions the UI reads.
 */
export type {
  CodevalancheDesktopPtyAgentRunRecord,
  CodevalancheDesktopPtyOwner,
  CodevalancheDesktopPtyOwnerKind,
  CodevalancheDesktopPtyOwnerSeam,
} from "./codevalancheDesktopPtyOwner.cjs"

/**
 * Lifecycle of a single interactive PTY session.
 *
 * There is no "awaiting approval" step: the host's "Start a terminal?" prompt
 * was removed by owner decision on 7 Oct 2026, so a planned session goes
 * straight to `starting`.
 */
export type CodevalancheDesktopPtySessionStatus =
  | "planned"
  | "starting"
  | "running"
  | "exited"
  | "closed"
  | "blocked"

/**
 * Where a session title came from. A title is only ever *observed*, never
 * invented: it is the shell Codevalanche launched, or the foreground process the
 * PTY reported. There is deliberately no branch that can name a provider.
 */
type CodevalancheDesktopPtyTitleSource = "shell" | "foreground_process"

type CodevalancheDesktopPtySessionIdentity = {
  sessionId: string
  workspaceRoot: string
  cwd: string
  shell: CodevalancheDesktopShellKind
  /**
   * Who started this session. Never invented by the renderer: it is the stamp
   * the main process put on the plan, carried back so the tab can name an owner
   * the host would agree with.
   */
  owner: CodevalancheDesktopPtyOwner
}

export type CodevalancheDesktopPtySession = CodevalancheDesktopPtySessionIdentity & {
  status: CodevalancheDesktopPtySessionStatus
  title: string
  titleSource: CodevalancheDesktopPtyTitleSource
  cols: number
  rows: number
  /** OS pid of the PTY leader once running; null before spawn and after exit. */
  pid: number | null
  exitCode: number | null
  exitSignal: number | null
  createdAt: string
  startedAt: string | null
  endedAt: string | null
  /** Reason a session is blocked; null on every other status. */
  blockedReason: string | null
}

/**
 * Viewport bounds come from the canonical CJS leaf so the host and the UI
 * cannot bound a terminal differently. Re-exported, never re-declared.
 */
export {
  CODEVALANCHE_DESKTOP_PTY_DEFAULT_COLS,
  CODEVALANCHE_DESKTOP_PTY_DEFAULT_ROWS,
  CODEVALANCHE_DESKTOP_PTY_MAX_COLS,
  CODEVALANCHE_DESKTOP_PTY_MAX_ROWS,
  CODEVALANCHE_DESKTOP_PTY_MIN_COLS,
  CODEVALANCHE_DESKTOP_PTY_MIN_ROWS,
} from "./codevalancheDesktopPtyViewport.cjs"

/** Human labels for the finite set of shells Codevalanche is allowed to launch. */
export { CODEVALANCHE_DESKTOP_SHELL_LABELS as CODEVALANCHE_DESKTOP_PTY_SHELL_LABELS } from "./platform/terminal.ts"
