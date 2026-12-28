/**
 * Codevalanche Desktop - renderer-side PTY bridge.
 *
 * Renderer-safe by construction: no Node builtins, no native imports, no
 * main-process modules. Everything here talks to the preload bridge, which
 * forwards plain JSON. If the bridge is absent the terminal reports that
 * plainly instead of pretending a session could start.
 */

import {
  type DesktopHostResult,
  createDesktopPtyControls, type DesktopPtyControls, type NativePtyControls,
  createDesktopPtyStream, type DesktopPtyEvent, type DesktopPtyStream, type NativePtyStream,
  createDesktopPtyLifecycle, type DesktopPtyLifecycle, type NativePtyLifecycle,
} from "../generated/contracts/desktop-host/index.ts"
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
export type {
  CodevalancheDesktopPtyFrameCursorDecision,
  CodevalancheDesktopPtyReplayCursorDecision,
  CodevalancheDesktopPtyReplayResult,
  CodevalancheDesktopPtyReplayStatus,
} from "./codevalancheDesktopPtyReplayCursor.cjs"

export type CodevalancheDesktopPtyEvent = DesktopPtyEvent

type Directory = Extract<DesktopHostResult<"pty_list">, { ok: true }>
type PtyDirectoryRow = Directory["sessions"][number]
type Ended = Directory["ended"][number]

// Older snapshots consumed by the restore helpers can lack metadata. Their
// field types still come from the same directory as newly received records.
type CodevalancheDesktopPtyLiveSessionRecord = Pick<PtyDirectoryRow, "sessionId" | "pid"> & Partial<PtyDirectoryRow>
export type CodevalancheDesktopPtyEndedSessionRecord =
  Pick<Ended, "sessionId"> & Partial<Omit<Ended, "startedAt">> & { startedAt?: Ended["startedAt"] | null }

export type CodevalancheDesktopPtyDirectoryResponse = {
  ok: DesktopHostResult<"pty_list">["ok"]
  supportsBoundedReplay?: boolean
  sessions?: CodevalancheDesktopPtyLiveSessionRecord[]
  ended?: CodevalancheDesktopPtyEndedSessionRecord[]
  error?: string
}

export type CodevalancheDesktopPtyBridge = DesktopPtyControls & DesktopPtyStream & DesktopPtyLifecycle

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
type NativeBridge = NativePtyLifecycle & NativePtyControls & NativePtyStream
const checkedBridges = new WeakMap<NativeBridge, CodevalancheDesktopPtyBridge>()

function isNativeBridge(value: unknown): value is NativeBridge {
  return typeof value === "object" && value !== null &&
    CODEVALANCHE_DESKTOP_PTY_BRIDGE_METHODS.every(key => typeof Reflect.get(value, key) === "function")
}

export function resolveCodevalancheDesktopPtyBridge(): CodevalancheDesktopPtyBridge | null {
  if (typeof globalThis === "undefined") return null
  const desktop: unknown = Reflect.get(globalThis, "codevalancheDesktop")
  if (!desktop || typeof desktop !== "object") return null
  const pty: unknown = Reflect.get(desktop, "pty")
  if (!isNativeBridge(pty)) return null
  const cached = checkedBridges.get(pty)
  if (cached) return cached
  const bridge: CodevalancheDesktopPtyBridge = {
    ...createDesktopPtyLifecycle(pty),
    ...createDesktopPtyStream(pty),
    ...createDesktopPtyControls(pty),
  }
  checkedBridges.set(pty, bridge)
  return bridge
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
