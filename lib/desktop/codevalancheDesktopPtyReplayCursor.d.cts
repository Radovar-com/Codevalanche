/**
 * Types for the canonical PTY replay cursor leaf.
 *
 * The implementation lives in `codevalancheDesktopPtyReplayCursor.cjs` and is shared
 * by the Electron main-process host and the renderer-safe client. This
 * declaration must never grow logic of its own.
 */

export type CodevalancheDesktopPtyReplayStatus = import("../generated/contracts/desktop-host/index.ts").DesktopPtyReplayStatus
export type CodevalancheDesktopPtyReplayResult = import("../generated/contracts/desktop-host/index.ts").DesktopPtyReplayResult

export type CodevalancheDesktopPtyReplayLogEntry = {
  readonly text: string
  readonly bytes: number
  readonly startOffset: number
  readonly endOffset: number
}

export type CodevalancheDesktopPtyReplayLog = {
  readonly maxRetainedBytes: number
  entries: CodevalancheDesktopPtyReplayLogEntry[]
  retainedBytes: number
  retainedFromOffset: number
  producedBytes: number
  evictedBytes: number
}

export type CodevalancheDesktopPtyFrameCursorStatus =
  | "empty"
  | "duplicate"
  | "contiguous"
  | "gap"
  | "overlap"

export type CodevalancheDesktopPtyFrameCursorDecision = {
  readonly status: CodevalancheDesktopPtyFrameCursorStatus
  readonly write: string
  readonly nextCursor: number
  readonly missingBytes: number
  readonly resyncRequired: boolean
}

export type CodevalancheDesktopPtyReplayCursorStatus =
  | "exact"
  | "sliced"
  | "gap"
  | "duplicate"
  | "stale"
  | "unresolvable"
  | CodevalancheDesktopPtyReplayStatus

export type CodevalancheDesktopPtyReplayCursorDecision = {
  readonly status: CodevalancheDesktopPtyReplayCursorStatus
  readonly write: string
  readonly nextCursor: number
  readonly missingBytes: number
  readonly resyncRequired: boolean
}

export declare const CODEVALANCHE_DESKTOP_PTY_REPLAY_EXACT: "exact"
export declare const CODEVALANCHE_DESKTOP_PTY_REPLAY_GAP: "gap"
export declare const CODEVALANCHE_DESKTOP_PTY_REPLAY_AHEAD_OF_PRODUCTION: "ahead_of_production"
export declare const CODEVALANCHE_DESKTOP_PTY_REPLAY_UNALIGNED_CURSOR: "unaligned_cursor"
export declare const CODEVALANCHE_DESKTOP_PTY_REPLAY_UNKNOWN_SESSION: "unknown_session"
export declare const CODEVALANCHE_DESKTOP_PTY_REPLAY_STATUSES: {
  readonly exact: "exact"
  readonly gap: "gap"
  readonly aheadOfProduction: "ahead_of_production"
  readonly unalignedCursor: "unaligned_cursor"
  readonly unknownSession: "unknown_session"
}
export declare const CODEVALANCHE_DESKTOP_PTY_REPLAY_SERVING_STATUSES: readonly CodevalancheDesktopPtyReplayStatus[]
export declare const CODEVALANCHE_DESKTOP_PTY_REPLAY_DEFAULT_MAX_RETAINED_BYTES: number

export declare function measureCodevalancheDesktopPtyReplayBytes(text: string): number

export declare function createCodevalancheDesktopPtyReplayLog(input?: {
  maxRetainedBytes?: number
}): CodevalancheDesktopPtyReplayLog

export declare function appendCodevalancheDesktopPtyReplayLog(
  log: CodevalancheDesktopPtyReplayLog,
  text: string,
): { startOffset: number; endOffset: number; bytes: number; evictedBytes: number }

export declare function resolveCodevalancheDesktopPtyReplay(
  log: CodevalancheDesktopPtyReplayLog,
  fromOffset: unknown,
): CodevalancheDesktopPtyReplayResult

export declare function applyCodevalancheDesktopPtyFrameCursor(
  cursor: number,
  frame: { fromOffset?: unknown; toOffset?: unknown; data?: unknown },
): CodevalancheDesktopPtyFrameCursorDecision

export declare function applyCodevalancheDesktopPtyReplayCursor(
  cursor: number,
  replay: CodevalancheDesktopPtyReplayResult | null | undefined,
): CodevalancheDesktopPtyReplayCursorDecision

export declare function formatCodevalancheDesktopPtyReplayNotice(
  result: { status?: unknown; missingBytes?: unknown } | null | undefined,
): string
