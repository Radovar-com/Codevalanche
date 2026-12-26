/**
 * Codevalanche Desktop - renderer-side PTY bridge.
 *
 * Renderer-safe by construction: no Node builtins, no native imports, no
 * main-process modules. Everything here talks to the preload bridge, which
 * forwards plain JSON. If the bridge is absent the terminal reports that
 * plainly instead of pretending a session could start.
 */

import {
  appendCodevalancheDesktopPtyOutput,
  createCodevalancheDesktopPtyOutputBuffer,
  drainCodevalancheDesktopPtyOutput,
  formatCodevalancheDesktopPtyTruncationNotice,
  type CodevalancheDesktopPtyDropAccounting,
  type CodevalancheDesktopPtyOutputBuffer,
} from "./codevalancheDesktopPtyOutputBuffer.ts"
import {
  applyCodevalancheDesktopPtyFrameCursor,
  applyCodevalancheDesktopPtyReplayCursor,
  formatCodevalancheDesktopPtyReplayNotice,
  type CodevalancheDesktopPtyFrameCursorDecision,
  type CodevalancheDesktopPtyReplayResult,
} from "./codevalancheDesktopPtyReplayCursor.cjs"
import type {
  CodevalancheDesktopPtyOwner,
  CodevalancheDesktopShellKind,
} from "./codevalancheDesktopPtyTypes.ts"

export type {
  CodevalancheDesktopPtyFrameCursorDecision,
  CodevalancheDesktopPtyReplayCursorDecision,
  CodevalancheDesktopPtyReplayResult,
  CodevalancheDesktopPtyReplayStatus,
} from "./codevalancheDesktopPtyReplayCursor.cjs"

type CodevalancheDesktopPtyPlanResponse = {
  ok: boolean
  sessionId?: string
  plan?: {
    workspaceRoot: string
    cwd: string
    shell: CodevalancheDesktopShellKind
    risk: "allow" | "approval_required" | "blocked"
    reason: string | null
    /**
     * Stamped by the main process, never by this side. The renderer reads it
     * and renders it; it has no way to produce one and no reason to try.
     */
    owner?: CodevalancheDesktopPtyOwner
  }
  error?: string
}

type CodevalancheDesktopPtyStartResponse = {
  ok: boolean
  sessionId?: string
  pid?: number
  startedAt?: string
  owner?: CodevalancheDesktopPtyOwner
  error?: string
}

export type CodevalancheDesktopPtyEvent =
  | {
    type: "data"
    sessionId: string
    data: string
    /** Absolute byte span of the session stream this frame carries. */
    fromOffset: number
    toOffset: number
    /** The session's running total so far, not this frame's share of it. */
    drops: CodevalancheDesktopPtyDropAccounting | null
  }
  | {
    type: "exit"
    sessionId: string
    exitCode: number | null
    signal: number | null
    endedAt: string
    closedByUser: boolean
  }

/**
 * One live session as the host's directory reports it. The renderer reads these
 * fields; it authors none of them - `owner` above all, which is the stamp the
 * main process froze when the shell was created.
 */
type CodevalancheDesktopPtyLiveSessionRecord = {
  sessionId: string
  pid: number
  owner?: CodevalancheDesktopPtyOwner
  shell?: CodevalancheDesktopShellKind
  cwd?: string
  workspaceRoot?: string
  /** The project it was opened in (ui-1141); null or absent for one opened without. */
  workspaceId?: string | null
  startedAt?: string
  producedBytes?: number
  retainedFromOffset?: number
}

/** One session the host remembers ending. Metadata only - never its output. */
export type CodevalancheDesktopPtyEndedSessionRecord = {
  sessionId: string
  owner?: CodevalancheDesktopPtyOwner
  shell?: CodevalancheDesktopShellKind
  cwd?: string
  workspaceRoot?: string
  startedAt?: string | null
  endedAt?: string | null
  exitCode?: number | null
  closedByUser?: boolean
  producedBytes?: number
}

export type CodevalancheDesktopPtyDirectoryResponse = {
  ok: boolean
  supportsBoundedReplay?: boolean
  sessions?: CodevalancheDesktopPtyLiveSessionRecord[]
  ended?: CodevalancheDesktopPtyEndedSessionRecord[]
  error?: string
}

export type CodevalancheDesktopPtyBridge = {
  plan: (request: {
    workspaceRoot: string
    /** The project the shell is opened in (ui-1141). */
    workspaceId?: string
    cwd?: string
    shell?: string
    cols?: number
    rows?: number
  }) => Promise<CodevalancheDesktopPtyPlanResponse>
  /**
   * Spawns the planned session, or DENIES it.
   *
   * `approved` is optional, and `true` is not a thing to send: the plan the
   * host built is the whole authorization, so a renderer-asserted `true`
   * authorizes nothing. Since the owner decision of 7 Oct 2026 there is no
   * approval prompt at all — a contained, governed shell starts at once
   * (desktop/src-tauri/src/commands/authorities/pty_plan.rs). The flag keeps
   * exactly one meaning in the host contract: `false` denies. The Studio no
   * longer sends it, having nothing to withdraw.
   *
   * `cols`/`rows` are optional for the same reason: a denial has no viewport.
   */
  start: (request: {
    sessionId: string
    approved?: false
    cols?: number
    rows?: number
  }) => Promise<CodevalancheDesktopPtyStartResponse>
  write: (sessionId: string, data: string) => Promise<{ ok: boolean; error?: string }>
  resize: (sessionId: string, cols: number, rows: number) => Promise<{ ok: boolean }>
  /**
   * Ctrl+C, with the escalation the host authority applies for every caller.
   *
   * A first press is a real Ctrl+C. A press that arrives after the authority's
   * bounded grace, while the same command is still running, escalates to
   * killing the foreground process tree — the shell survives either way, and
   * `escalated` says which of the two happened. The request shape is
   * unchanged: escalating on a repeat is a policy, not a second command.
   */
  interrupt: (sessionId: string) => Promise<{ ok: boolean; escalated?: boolean }>
  close: (sessionId: string) => Promise<{ ok: boolean; closed?: boolean; cancelledBeforeSpawn?: boolean }>
  /**
   * The host's session directory: live sessions AND the ones it remembers
   * ending. Both halves are needed after a renderer reload - see
   * `resolveCodevalancheDesktopPtyDirectory`.
   */
  list: () => Promise<CodevalancheDesktopPtyDirectoryResponse>
  /**
   * Cursor replay. `fromOffset` is the absolute offset this window has already
   * rendered; the answer is a typed outcome, never a bare buffer.
   */
  replay: (
    sessionId: string,
    fromOffset: number,
    maxBytes?: number,
  ) => Promise<{ ok: boolean; replay?: CodevalancheDesktopPtyReplayResult; error?: string }>
  subscribe: (callback: (event: CodevalancheDesktopPtyEvent) => void) => () => void
}

/**
 * The complete method surface a preload must expose to count as a terminal
 * bridge. `replay` is required, not optional: an older preload that only
 * offers the buffer-shaped `scrollback` yields no bridge at all, and the
 * terminal says it is unavailable - which beats reattaching through a path
 * that cannot report loss. Exported so tests build their bridge fixtures from
 * the production list instead of a private copy that can drift.
 */
export const CODEVALANCHE_DESKTOP_PTY_BRIDGE_METHODS = Object.freeze([
  "plan", "start", "write", "resize", "interrupt", "close", "list", "replay",
  "subscribe",
] as const) satisfies readonly (keyof CodevalancheDesktopPtyBridge)[]

/**
 * Reads the preload bridge.
 *
 * Returns null in a browser tab or when the desktop shell did not install the
 * PTY surface - for instance because the native binary is missing. Callers
 * must surface that as an actionable message rather than silently degrading
 * to some other execution path.
 */
export function resolveCodevalancheDesktopPtyBridge(): CodevalancheDesktopPtyBridge | null {
  if (typeof globalThis === "undefined") return null
  const desktop = (globalThis as Record<string, unknown>).codevalancheDesktop as
    | { pty?: unknown }
    | undefined
  const pty = desktop?.pty
  if (!pty || typeof pty !== "object") return null
  const candidate = pty as Partial<CodevalancheDesktopPtyBridge>
  return CODEVALANCHE_DESKTOP_PTY_BRIDGE_METHODS.every((key) => typeof candidate[key] === "function")
    ? (pty as CodevalancheDesktopPtyBridge)
    : null
}

// ---------------------------------------------------------------------------
// Surviving a renderer restart
//
// The Electron main process outlives the window. A reload therefore destroys
// every terminal TAB while every SHELL keeps running, and a window that comes
// back with empty state has three ways to be wrong, in increasing order of
// harm:
//
//   - it shows nothing, and the user's build is running invisibly;
//   - it offers a "new terminal" that starts a SECOND shell beside the first;
//   - it shows a tab whose identity it made up.
//
// The cure is that the window asks the host what exists and adopts the answer.
// These functions are the pure half of that: they read a directory response and
// nothing else, so the rules are testable without a browser or a PTY.
// ---------------------------------------------------------------------------

export type CodevalancheDesktopPtyDirectory = {
  /** Sessions still running, ready to be adopted back into tabs. */
  live: CodevalancheDesktopPtyLiveSessionRecord[]
  /** Sessions that ended - possibly while this window was not listening. */
  ended: CodevalancheDesktopPtyEndedSessionRecord[]
  /**
   * True when the host could not be asked at all. Distinct from an empty
   * directory: "there are no terminals" and "Codevalanche could not tell you whether
   * there are terminals" must not render the same way.
   */
  unavailable: boolean
}

/**
 * Reads a directory response.
 *
 * A refused or malformed answer yields an EMPTY directory marked unavailable,
 * never a partial one: adopting half a directory would leave the other half's
 * shells running with no tab, which is the invisible-process state this exists
 * to prevent. Entries without a usable session id are dropped rather than
 * repaired - an id is the one field every later call is addressed by.
 */
export function resolveCodevalancheDesktopPtyDirectory(
  response: CodevalancheDesktopPtyDirectoryResponse | null | undefined,
): CodevalancheDesktopPtyDirectory {
  if (!response || response.ok !== true) return { live: [], ended: [], unavailable: true }
  const live = Array.isArray(response.sessions) ? response.sessions : []
  const ended = Array.isArray(response.ended) ? response.ended : []
  const hasId = (record: { sessionId?: unknown }): boolean =>
    typeof record?.sessionId === "string" && record.sessionId !== ""
  return {
    live: live.filter(hasId),
    ended: ended.filter(hasId),
    unavailable: false,
  }
}

/**
 * A bounded, per-session render queue.
 *
 * The main process already bounds what it sends, but the renderer must bound
 * what it *retains*: if xterm cannot keep up, appending every frame to an
 * array grows without limit and the tab eventually takes the window down.
 * This reuses the same byte-bounded buffer with drop accounting, so a
 * renderer-side overflow is reported exactly like a host-side one.
 */
type CodevalancheDesktopPtyRenderQueue = {
  buffers: Map<string, CodevalancheDesktopPtyOutputBuffer>
  maxBytesPerSession: number
}

export function createCodevalancheDesktopPtyRenderQueue(input?: {
  maxBytesPerSession?: number
}): CodevalancheDesktopPtyRenderQueue {
  return {
    buffers: new Map(),
    maxBytesPerSession:
      typeof input?.maxBytesPerSession === "number" && input.maxBytesPerSession > 0
        ? input.maxBytesPerSession
        : 256 * 1024,
  }
}

export function enqueueCodevalancheDesktopPtyFrame(
  queue: CodevalancheDesktopPtyRenderQueue,
  input: { sessionId: string; data: string; drops: CodevalancheDesktopPtyDropAccounting | null },
): void {
  let buffer = queue.buffers.get(input.sessionId)
  if (!buffer) {
    buffer = createCodevalancheDesktopPtyOutputBuffer({
      maxPendingBytes: queue.maxBytesPerSession,
      maxScrollbackBytes: queue.maxBytesPerSession,
    })
    queue.buffers.set(input.sessionId, buffer)
  }
  // A host-side drop is rendered inline so the gap is visible at the point it
  // happened, not summarised somewhere the user will not look.
  if (input.drops && input.drops.droppedBytes > 0) {
    appendCodevalancheDesktopPtyOutput(buffer, formatCodevalancheDesktopPtyTruncationNotice(input.drops))
  }
  if (input.data) appendCodevalancheDesktopPtyOutput(buffer, input.data)
}

/**
 * Drains a session's queue into the string that should be written to xterm.
 * Renderer-side drops get the same visible notice as host-side ones.
 */
export function drainCodevalancheDesktopPtyRenderQueue(
  queue: CodevalancheDesktopPtyRenderQueue,
  sessionId: string,
): string {
  const buffer = queue.buffers.get(sessionId)
  if (!buffer) return ""
  const drained = drainCodevalancheDesktopPtyOutput(buffer)
  if (!drained) return ""
  const notice = drained.drops ? formatCodevalancheDesktopPtyTruncationNotice(drained.drops) : ""
  return `${drained.data}${notice}`
}

export function releaseCodevalancheDesktopPtyRenderQueue(
  queue: CodevalancheDesktopPtyRenderQueue,
  sessionId: string,
): void {
  queue.buffers.delete(sessionId)
}

// ---------------------------------------------------------------------------
// Cursor discipline
//
// The renderer receives the same byte stream over two channels - live frames
// and replays - so "write whatever arrives" duplicates output. These two pure
// functions are the whole rule: a write is produced only for bytes the cursor
// has not passed, and anything that is not a clean continuation produces a
// visible notice rather than a silent stitch.
// ---------------------------------------------------------------------------

export type CodevalancheDesktopPtyCursorWrite = {
  /** Exactly what should be written to the terminal, notices included. */
  write: string
  /** Where the cursor lands afterwards. */
  nextCursor: number
  /** Bytes that existed and will never be shown. Zero on a clean path. */
  missingBytes: number
  /** True when the caller must ask the host for a replay from `nextCursor`. */
  resyncRequired: boolean
  /** The typed outcome, for tests and diagnostics. */
  status: string
}

/**
 * Applies a live frame to a cursor.
 *
 * A frame entirely behind the cursor is dropped: on this transport a replay and
 * a frame can carry the same bytes, and writing both is the duplication users
 * read as "it ran twice". A frame that starts past the cursor, or that
 * straddles it, is withheld with `resyncRequired` set: the missing span is
 * normally still in the host's retained log, so the caller asks for a replay
 * instead of stamping a loss notice over recoverable bytes. Whether anything
 * was truly lost is then the replay answer's to say.
 */
export function applyCodevalancheDesktopPtyLiveFrame(
  cursor: number,
  frame: { data: string; fromOffset?: unknown; toOffset?: unknown },
): CodevalancheDesktopPtyCursorWrite {
  const decision: CodevalancheDesktopPtyFrameCursorDecision =
    applyCodevalancheDesktopPtyFrameCursor(cursor, frame)
  return {
    write: decision.write,
    nextCursor: decision.nextCursor,
    missingBytes: decision.missingBytes,
    resyncRequired: decision.resyncRequired,
    status: decision.status,
  }
}

/**
 * Applies a replay response to the cursor the screen has NOW.
 *
 * The caller must read its cursor AFTER the response arrives, not before the
 * request was sent: live frames land during the round trip, and judging the
 * answer against a stale cursor re-renders bytes the screen already shows.
 * That exact double-render was measured on this path ("AAAAAA" for "AAA")
 * before positioning moved onto the response.
 *
 * A refused replay writes its explanation and nothing else, and leaves the
 * cursor exactly where it was: a refusal must not look like a resume, and it
 * must not advance a position the user never saw. A stale answer - one built
 * for a screen state that no longer exists - is discarded with
 * `resyncRequired` set so the caller asks again from where it really is.
 */
export function applyCodevalancheDesktopPtyReplay(
  cursor: number,
  response: { ok?: boolean; replay?: CodevalancheDesktopPtyReplayResult; error?: string } | null | undefined,
): CodevalancheDesktopPtyCursorWrite {
  const replay = response && response.ok ? response.replay : undefined
  if (!replay) {
    return {
      write: "\r\n[Codevalanche: this terminal could not be resumed. Nothing was replayed.]\r\n",
      nextCursor: cursor,
      missingBytes: 0,
      resyncRequired: false,
      status: "unavailable",
    }
  }
  if (replay.toOffset === null) {
    return {
      write: formatCodevalancheDesktopPtyReplayNotice(replay),
      nextCursor: cursor,
      missingBytes: replay.missingBytes,
      resyncRequired: false,
      status: replay.status,
    }
  }
  const decision = applyCodevalancheDesktopPtyReplayCursor(cursor, replay)
  // Only losses relative to THIS screen are announced: the decision's count is
  // measured against the current cursor, not the offset the request carried.
  const notice = decision.status === "gap"
    ? formatCodevalancheDesktopPtyReplayNotice(decision)
    : decision.status === "unresolvable"
      ? formatCodevalancheDesktopPtyReplayNotice({ status: "unaligned_cursor" })
      : ""
  return {
    write: `${notice}${decision.write}`,
    nextCursor: decision.nextCursor,
    missingBytes: decision.missingBytes,
    resyncRequired: decision.resyncRequired,
    status: decision.status,
  }
}
