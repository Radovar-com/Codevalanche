/**
 * Codevalanche Desktop - interactive terminal tab state.
 *
 * Pure and Node-free: the renderer owns tab presentation, but every rule that
 * decides *which* session a keystroke, a resize or an output frame belongs to
 * lives here, where it can be tested without a browser or a PTY.
 *
 * The routing rules exist because the failure modes are silent and dangerous:
 * a keystroke delivered to the previous tab after a switch types into the
 * wrong shell, and an output frame from a closed session repaints a terminal
 * the user already dismissed.
 */

import {
  isCodevalancheDesktopPtySessionInteractive,
  isCodevalancheDesktopPtyTerminalStatus,
  markCodevalancheDesktopPtySessionExited,
  markCodevalancheDesktopPtySessionStarted,
  resizeCodevalancheDesktopPtySession,
} from "./codevalancheDesktopPtySessionModel.ts"
import type { CodevalancheDesktopPtyDropAccounting } from "./codevalancheDesktopPtyOutputBuffer.ts"
import type { CodevalancheDesktopPtySession } from "./codevalancheDesktopPtyTypes.ts"

export type CodevalancheDesktopPtyTabs = {
  /** Session state keyed by id. Null-prototype so a session id cannot collide
   *  with an Object.prototype member. */
  sessions: Record<string, CodevalancheDesktopPtySession>
  /** Presentation order of the tab strip. */
  order: string[]
  activeSessionId: string | null
}

export function createCodevalancheDesktopPtyTabs(): CodevalancheDesktopPtyTabs {
  return {
    sessions: Object.create(null) as Record<string, CodevalancheDesktopPtySession>,
    order: [],
    activeSessionId: null,
  }
}

function cloneSessions(
  sessions: Record<string, CodevalancheDesktopPtySession>,
): Record<string, CodevalancheDesktopPtySession> {
  const next = Object.create(null) as Record<string, CodevalancheDesktopPtySession>
  for (const key of Object.keys(sessions)) next[key] = sessions[key]!
  return next
}

export function getCodevalancheDesktopPtySession(
  tabs: CodevalancheDesktopPtyTabs,
  sessionId: string | null | undefined,
): CodevalancheDesktopPtySession | null {
  if (typeof sessionId !== "string" || !sessionId) return null
  return Object.prototype.hasOwnProperty.call(tabs.sessions, sessionId)
    ? tabs.sessions[sessionId]!
    : null
}

export function addCodevalancheDesktopPtyTab(
  tabs: CodevalancheDesktopPtyTabs,
  session: CodevalancheDesktopPtySession,
): CodevalancheDesktopPtyTabs {
  if (getCodevalancheDesktopPtySession(tabs, session.sessionId)) return tabs
  const sessions = cloneSessions(tabs.sessions)
  sessions[session.sessionId] = session
  return {
    sessions,
    order: [...tabs.order, session.sessionId],
    // A newly opened tab becomes active, which is what the user expects.
    activeSessionId: session.sessionId,
  }
}

/** Activating an unknown tab is a no-op rather than clearing the selection. */
export function setActiveCodevalancheDesktopPtyTab(
  tabs: CodevalancheDesktopPtyTabs,
  sessionId: string,
): CodevalancheDesktopPtyTabs {
  if (!getCodevalancheDesktopPtySession(tabs, sessionId)) return tabs
  if (tabs.activeSessionId === sessionId) return tabs
  return { ...tabs, activeSessionId: sessionId }
}

/**
 * Removes exactly one tab.
 *
 * Every other session is left untouched - the caller terminates only the id
 * this returns, so closing one tab can never take a sibling shell down.
 */
export function closeCodevalancheDesktopPtyTab(
  tabs: CodevalancheDesktopPtyTabs,
  sessionId: string,
): { tabs: CodevalancheDesktopPtyTabs; terminatedSessionId: string | null } {
  const existing = getCodevalancheDesktopPtySession(tabs, sessionId)
  if (!existing) return { tabs, terminatedSessionId: null }

  const sessions = cloneSessions(tabs.sessions)
  delete sessions[sessionId]
  const order = tabs.order.filter((id) => id !== sessionId)

  let activeSessionId = tabs.activeSessionId
  if (activeSessionId === sessionId) {
    const removedIndex = tabs.order.indexOf(sessionId)
    // Prefer the neighbour to the left, matching every tabbed UI convention.
    activeSessionId = order[Math.max(0, removedIndex - 1)] ?? null
  }

  return {
    tabs: { sessions, order, activeSessionId },
    // Only a session that actually owns a process needs terminating.
    terminatedSessionId: isCodevalancheDesktopPtyTerminalStatus(existing.status) ? null : sessionId,
  }
}

/**
 * The session a keystroke may be delivered to.
 *
 * Returns null unless the active tab owns a live PTY. A session that is still
 * `starting` deliberately refuses input: the shell does not exist yet, and
 * buffering keystrokes into a not-yet-spawned process is how input ends up
 * replayed into the wrong shell.
 */
export function resolveCodevalancheDesktopPtyInputTarget(
  tabs: CodevalancheDesktopPtyTabs,
): string | null {
  const session = getCodevalancheDesktopPtySession(tabs, tabs.activeSessionId)
  if (!session) return null
  return isCodevalancheDesktopPtySessionInteractive(session) ? session.sessionId : null
}

/** Resize follows the same rule: only the active, live session is resized. */
function resolveCodevalancheDesktopPtyResizeTarget(
  tabs: CodevalancheDesktopPtyTabs,
): string | null {
  return resolveCodevalancheDesktopPtyInputTarget(tabs)
}

export type CodevalancheDesktopPtyFrameRouting =
  | { accepted: true; sessionId: string; data: string; drops: CodevalancheDesktopPtyDropAccounting | null }
  | { accepted: false; reason: "unknown_session" | "terminal_session" }

/**
 * Decides whether an incoming output frame may be written to a terminal.
 *
 * Frames are addressed by session id, never by "the active tab", so a frame
 * that arrives while the user is on another tab still lands in its own
 * session's buffer instead of the visible one. Frames for sessions that have
 * exited or closed are dropped: the PTY host can emit a trailing frame after
 * a close, and repainting a dismissed terminal would be a lie.
 */
export function routeCodevalancheDesktopPtyFrame(
  tabs: CodevalancheDesktopPtyTabs,
  frame: { sessionId?: unknown; data?: unknown; drops?: CodevalancheDesktopPtyDropAccounting | null },
): CodevalancheDesktopPtyFrameRouting {
  const session = getCodevalancheDesktopPtySession(
    tabs,
    typeof frame?.sessionId === "string" ? frame.sessionId : null,
  )
  if (!session) return { accepted: false, reason: "unknown_session" }
  if (isCodevalancheDesktopPtyTerminalStatus(session.status)) {
    return { accepted: false, reason: "terminal_session" }
  }
  return {
    accepted: true,
    sessionId: session.sessionId,
    data: typeof frame.data === "string" ? frame.data : "",
    drops: frame.drops ?? null,
  }
}

function replaceSession(
  tabs: CodevalancheDesktopPtyTabs,
  sessionId: string,
  next: CodevalancheDesktopPtySession,
): CodevalancheDesktopPtyTabs {
  const sessions = cloneSessions(tabs.sessions)
  sessions[sessionId] = next
  return { ...tabs, sessions }
}

export function applyCodevalancheDesktopPtyStarted(
  tabs: CodevalancheDesktopPtyTabs,
  input: { sessionId: string; pid: number; startedAt: string },
): CodevalancheDesktopPtyTabs {
  const session = getCodevalancheDesktopPtySession(tabs, input.sessionId)
  if (!session) return tabs
  // PID 0 is never a real process: refuse to mark a session running on one,
  // or every downstream process-control decision inherits a bogus target.
  if (!Number.isInteger(input.pid) || input.pid <= 0) return tabs
  const next = markCodevalancheDesktopPtySessionStarted(session, {
    pid: input.pid,
    startedAt: input.startedAt,
  })
  return next === session ? tabs : replaceSession(tabs, input.sessionId, next)
}

export function applyCodevalancheDesktopPtyExit(
  tabs: CodevalancheDesktopPtyTabs,
  input: { sessionId: string; exitCode: number | null; signal?: number | null; endedAt: string },
): CodevalancheDesktopPtyTabs {
  const session = getCodevalancheDesktopPtySession(tabs, input.sessionId)
  if (!session) return tabs
  const next = markCodevalancheDesktopPtySessionExited(session, input)
  return next === session ? tabs : replaceSession(tabs, input.sessionId, next)
}

/** Records a viewport change for the active session only. */
export function applyCodevalancheDesktopPtyResize(
  tabs: CodevalancheDesktopPtyTabs,
  input: { cols: unknown; rows: unknown },
): CodevalancheDesktopPtyTabs {
  const sessionId = resolveCodevalancheDesktopPtyResizeTarget(tabs)
  if (!sessionId) return tabs
  const session = getCodevalancheDesktopPtySession(tabs, sessionId)!
  const next = resizeCodevalancheDesktopPtySession(session, input)
  return next === session ? tabs : replaceSession(tabs, sessionId, next)
}

export function listCodevalancheDesktopPtyTabs(
  tabs: CodevalancheDesktopPtyTabs,
): CodevalancheDesktopPtySession[] {
  return tabs.order
    .map((sessionId) => getCodevalancheDesktopPtySession(tabs, sessionId))
    .filter((session): session is CodevalancheDesktopPtySession => session !== null)
}

/**
 * Closing a terminal tab (1.1.70 Astra #17): the live shell is closed first,
 * and the tab goes away only once the native side says it is closed. A close
 * that fails or is refused keeps the tab, so a shell that still runs is never
 * hidden from the person with nothing left to stop it.
 */
export async function closeCodevalancheDesktopPtyTabLiveFirst(input: {
  close: ((sessionId: string) => Promise<{ ok: boolean }>) | null
  /** The session this tab owns and terminates; null when it terminates none. */
  terminatedSessionId: string | null
  removeTab: () => void
}): Promise<boolean> {
  if (input.close && input.terminatedSessionId) {
    const closed = await input.close(input.terminatedSessionId).catch(() => null)
    if (!closed?.ok) return false
  }
  input.removeTab()
  return true
}
