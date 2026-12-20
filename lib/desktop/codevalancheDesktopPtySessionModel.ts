/**
 * Codevalanche Desktop - pure interactive PTY session state.
 *
 * Side-effect free: no spawning, no I/O, no Node builtins. Both the Electron
 * main process and the Studio renderer derive tab state from these helpers so
 * a session cannot look one way in the UI and another way in the host.
 */

import {
  assertCodevalancheDesktopPtyOwner,
  describeCodevalancheDesktopPtyOwner,
  detailCodevalancheDesktopPtyOwner,
  isCodevalancheDesktopPtyOwner,
} from "./codevalancheDesktopPtyOwner.cjs"
import { clampCodevalancheDesktopPtyViewport } from "./codevalancheDesktopPtyViewport.cjs"
import {
  CODEVALANCHE_DESKTOP_PTY_SHELL_LABELS,
  type CodevalancheDesktopPtyOwner,
  type CodevalancheDesktopPtySession,
  type CodevalancheDesktopPtySessionStatus,
  type CodevalancheDesktopShellKind,
} from "./codevalancheDesktopPtyTypes.ts"

/**
 * Statuses a session can never leave. Once a session is terminal it stays
 * terminal: this is what stops a late PTY exit from resurrecting a closed tab
 * or converting a closed session into a running one.
 */
const TERMINAL_STATUSES: ReadonlySet<CodevalancheDesktopPtySessionStatus> = new Set([
  "exited",
  "closed",
  "blocked",
])

const ALLOWED_TRANSITIONS: Record<
  CodevalancheDesktopPtySessionStatus,
  readonly CodevalancheDesktopPtySessionStatus[]
> = {
  planned: ["starting", "blocked", "closed"],
  starting: ["running", "exited", "closed"],
  running: ["exited", "closed"],
  exited: [],
  closed: [],
  blocked: [],
}

export function isCodevalancheDesktopPtyTerminalStatus(
  status: CodevalancheDesktopPtySessionStatus,
): boolean {
  return TERMINAL_STATUSES.has(status)
}

function canTransitionCodevalancheDesktopPtySession(
  from: CodevalancheDesktopPtySessionStatus,
  to: CodevalancheDesktopPtySessionStatus,
): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to)
}

/**
 * The viewport clamp is the canonical CJS implementation, re-exported rather
 * than reimplemented: the Electron authority leaf uses the very same function.
 */
export { clampCodevalancheDesktopPtyViewport }

/**
 * The title of a freshly planned session: the shell Codevalanche is about to
 * launch. There is no code path that accepts a caller-supplied title, which
 * is what keeps a provider name out of a terminal tab.
 */
function buildCodevalancheDesktopPtyShellTitle(shell: CodevalancheDesktopShellKind): string {
  return CODEVALANCHE_DESKTOP_PTY_SHELL_LABELS[shell]
}

/**
 * The ownership vocabulary is re-exported from the canonical leaf so the UI
 * never grows a second opinion about what "You" or an agent name means.
 */
export {
  describeCodevalancheDesktopPtyOwner,
  detailCodevalancheDesktopPtyOwner,
  isCodevalancheDesktopPtyOwner,
}

export function createCodevalancheDesktopPtySession(input: {
  sessionId: string
  workspaceRoot: string
  cwd: string
  shell: CodevalancheDesktopShellKind
  /**
   * Required, and validated. There is no default: a tab that quietly assumes
   * "the user" whenever the host forgot to say would be a confident lie in the
   * one place the answer has to be trustworthy.
   */
  owner: CodevalancheDesktopPtyOwner
  cols?: number
  rows?: number
  createdAt: string
  status?: Extract<CodevalancheDesktopPtySessionStatus, "planned" | "blocked">
  blockedReason?: string | null
}): CodevalancheDesktopPtySession {
  const viewport = clampCodevalancheDesktopPtyViewport({ cols: input.cols, rows: input.rows })
  const status = input.status ?? "planned"
  // Fails closed, before the tab exists. An unverifiable owner is refused here
  // rather than rendered as "Unknown", so a session can never reach the strip
  // without an attributable answer behind it.
  const owner = assertCodevalancheDesktopPtyOwner(input.owner)
  return {
    sessionId: input.sessionId,
    workspaceRoot: input.workspaceRoot,
    cwd: input.cwd,
    shell: input.shell,
    owner,
    status,
    title: buildCodevalancheDesktopPtyShellTitle(input.shell),
    titleSource: "shell",
    cols: viewport.cols,
    rows: viewport.rows,
    pid: null,
    exitCode: null,
    exitSignal: null,
    createdAt: input.createdAt,
    startedAt: null,
    endedAt: null,
    blockedReason: status === "blocked" ? (input.blockedReason ?? "Blocked.") : null,
  }
}

/**
 * Rebuilds the tab for a session that was already running before this window
 * existed - the renderer-restart path.
 *
 * Returns `null` rather than throwing, because a directory is a LIST: one
 * unusable entry must not cost the caller the other five sessions it was about
 * to restore. The caller counts the nulls and says so; a refusal that nobody
 * mentions is indistinguishable from a session that quietly disappeared.
 *
 * Every refusal below is the same rule wearing a different hat: a tab may only
 * exist for a session the HOST vouched for, exactly as the host described it.
 *
 *   - no owner stamp, or one that does not validate -> refused. There is
 *     deliberately no default. Falling back to "the user" here would be the
 *     renderer inventing an identity for a shell it did not create, which is
 *     precisely the self-attestation the ownership leaf exists to remove - and
 *     it would read as reassuring on a tab strip, which makes it worse.
 *   - a half-forged stamp (an agent kind carrying the UI seam, an agent with no
 *     run behind it) fails the same check, because seam and kind must agree.
 *   - pid 0 or absent -> refused. A tab that claims to be running must name the
 *     process it is running, or every later process decision inherits a target
 *     that does not exist.
 *
 * Nothing here is repaired or narrowed into acceptability: a record that does
 * not describe a real, attributable, running session produces no tab at all.
 */
export function adoptCodevalancheDesktopPtySession(input: {
  sessionId?: unknown
  owner?: unknown
  shell?: unknown
  cwd?: unknown
  workspaceRoot?: unknown
  pid?: unknown
  startedAt?: unknown
  cols?: number
  rows?: number
  /** When the adoption happened. Used only when the host reported no start. */
  adoptedAt: string
}): CodevalancheDesktopPtySession | null {
  if (typeof input.sessionId !== "string" || input.sessionId === "") return null
  // The identity gate. `isCodevalancheDesktopPtyOwner` is the whole check and there
  // is no branch past it: if this line stops refusing, a renderer-authored
  // stamp becomes a tab, which is the forgery this function exists to block.
  if (!isCodevalancheDesktopPtyOwner(input.owner)) return null
  if (!Number.isInteger(input.pid) || (input.pid as number) <= 0) return null
  if (typeof input.shell !== "string") return null
  if (!Object.prototype.hasOwnProperty.call(CODEVALANCHE_DESKTOP_PTY_SHELL_LABELS, input.shell)) {
    return null
  }

  const startedAt = typeof input.startedAt === "string" && input.startedAt !== ""
    ? input.startedAt
    : input.adoptedAt
  // Built through the ordinary lifecycle rather than assembled as a literal, so
  // an adopted tab is the same shape - and obeys the same transition table - as
  // one this window opened itself.
  const planned = createCodevalancheDesktopPtySession({
    sessionId: input.sessionId,
    workspaceRoot: typeof input.workspaceRoot === "string" ? input.workspaceRoot : "",
    cwd: typeof input.cwd === "string" ? input.cwd : "",
    shell: input.shell as CodevalancheDesktopShellKind,
    owner: input.owner as CodevalancheDesktopPtyOwner,
    cols: input.cols,
    rows: input.rows,
    createdAt: startedAt,
  })
  return markCodevalancheDesktopPtySessionStarted(
    markCodevalancheDesktopPtySessionStarting(planned),
    { pid: input.pid as number, startedAt },
  )
}

export function markCodevalancheDesktopPtySessionStarted(
  session: CodevalancheDesktopPtySession,
  input: { pid: number; startedAt: string },
): CodevalancheDesktopPtySession {
  if (!canTransitionCodevalancheDesktopPtySession(session.status, "running")) return session
  return { ...session, status: "running", pid: input.pid, startedAt: input.startedAt }
}

/**
 * Records a PTY exit.
 *
 * A session that is already terminal is returned untouched. That is the rule
 * that keeps a late exit from a killed process from overwriting the recorded
 * outcome of a session the user already closed.
 */
export function markCodevalancheDesktopPtySessionExited(
  session: CodevalancheDesktopPtySession,
  input: { exitCode: number | null; signal?: number | null; endedAt: string },
): CodevalancheDesktopPtySession {
  if (!canTransitionCodevalancheDesktopPtySession(session.status, "exited")) return session
  return {
    ...session,
    status: "exited",
    pid: null,
    exitCode: input.exitCode,
    exitSignal: input.signal ?? null,
    endedAt: input.endedAt,
  }
}

export function markCodevalancheDesktopPtySessionStarting(
  session: CodevalancheDesktopPtySession,
): CodevalancheDesktopPtySession {
  if (!canTransitionCodevalancheDesktopPtySession(session.status, "starting")) return session
  return { ...session, status: "starting" }
}

/** A session accepts input/resize only while it actually owns a live PTY. */
export function isCodevalancheDesktopPtySessionInteractive(
  session: CodevalancheDesktopPtySession,
): boolean {
  return session.status === "running" && session.pid !== null
}

export function resizeCodevalancheDesktopPtySession(
  session: CodevalancheDesktopPtySession,
  input: { cols: unknown; rows: unknown },
): CodevalancheDesktopPtySession {
  const viewport = clampCodevalancheDesktopPtyViewport(input)
  if (session.cols === viewport.cols && session.rows === viewport.rows) return session
  return { ...session, cols: viewport.cols, rows: viewport.rows }
}
