import { formatCodevalancheBytes as formatSharedBytes } from "../localization/codevalancheDisplayFormat.ts"
/**
 * Codevalanche Desktop - bounded PTY output with honest truncation accounting.
 *
 * A PTY can emit far faster than an Electron IPC channel and an xterm
 * renderer can absorb (`yes`, a chatty build, a cat of a large file). Two
 * separate bounds exist here, and neither one ever discards silently:
 *
 * - a *pending* window, drained on a flush tick, which is what applies
 *   backpressure to the live stream;
 * - a *scrollback* ring, which is what a reattaching panel replays.
 *
 * Both are byte-bounded rather than chunk-bounded: a single 8 MB write must
 * not be able to blow the budget just because it arrived as one chunk.
 *
 * Side-effect free and Node-free, so the identical accounting runs in the
 * main process and in the renderer.
 */

/** Live window drained every flush tick. Small: this is latency, not history. */
const CODEVALANCHE_DESKTOP_PTY_MAX_PENDING_BYTES = 256 * 1024

/** Replayable scrollback retained per session. */
const CODEVALANCHE_DESKTOP_PTY_MAX_SCROLLBACK_BYTES = 1024 * 1024

export type CodevalancheDesktopPtyDropAccounting = {
  droppedBytes: number
  droppedChunks: number
}

export type CodevalancheDesktopPtyOutputBuffer = {
  readonly maxPendingBytes: number
  readonly maxScrollbackBytes: number
  pending: string[]
  pendingBytes: number
  scrollback: string[]
  scrollbackBytes: number
  /** Drops not yet reported to the renderer. Cleared on drain. */
  pendingDrops: CodevalancheDesktopPtyDropAccounting
  /** Every drop this session has ever taken. Never cleared. */
  totalDrops: CodevalancheDesktopPtyDropAccounting
  seq: number
}

export function createCodevalancheDesktopPtyOutputBuffer(input?: {
  maxPendingBytes?: number
  maxScrollbackBytes?: number
}): CodevalancheDesktopPtyOutputBuffer {
  return {
    maxPendingBytes: positiveOr(input?.maxPendingBytes, CODEVALANCHE_DESKTOP_PTY_MAX_PENDING_BYTES),
    maxScrollbackBytes: positiveOr(input?.maxScrollbackBytes, CODEVALANCHE_DESKTOP_PTY_MAX_SCROLLBACK_BYTES),
    pending: [],
    pendingBytes: 0,
    scrollback: [],
    scrollbackBytes: 0,
    pendingDrops: { droppedBytes: 0, droppedChunks: 0 },
    totalDrops: { droppedBytes: 0, droppedChunks: 0 },
    seq: 0,
  }
}

function positiveOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback
}

/**
 * Measures a chunk the way the transport will carry it. UTF-16 code units are
 * the wrong unit for a byte budget once output contains box drawing or CJK.
 */
export function measureCodevalancheDesktopPtyChunk(data: string): number {
  let bytes = 0
  for (let index = 0; index < data.length; index += 1) {
    const code = data.codePointAt(index)!
    if (code > 0xffff) {
      bytes += 4
      index += 1
    } else if (code > 0x7ff) {
      bytes += 3
    } else if (code > 0x7f) {
      bytes += 2
    } else {
      bytes += 1
    }
  }
  return bytes
}

/**
 * Appends PTY output.
 *
 * When a bound is exceeded the *oldest* content goes first - a terminal is
 * read from the bottom, so the newest bytes are the ones worth keeping - and
 * the loss is recorded in both the pending and lifetime accounting.
 */
export function appendCodevalancheDesktopPtyOutput(
  buffer: CodevalancheDesktopPtyOutputBuffer,
  data: string,
): void {
  if (!data) return
  const bytes = measureCodevalancheDesktopPtyChunk(data)
  buffer.seq += 1

  buffer.pending.push(data)
  buffer.pendingBytes += bytes
  evict(buffer, "pending", buffer.maxPendingBytes)

  buffer.scrollback.push(data)
  buffer.scrollbackBytes += bytes
  evict(buffer, "scrollback", buffer.maxScrollbackBytes)
}

function evict(
  buffer: CodevalancheDesktopPtyOutputBuffer,
  region: "pending" | "scrollback",
  maxBytes: number,
): void {
  const isPending = region === "pending"
  while (
    (isPending ? buffer.pendingBytes : buffer.scrollbackBytes) > maxBytes
    && (isPending ? buffer.pending : buffer.scrollback).length > 0
  ) {
    const list = isPending ? buffer.pending : buffer.scrollback
    const oldest = list.shift()
    if (oldest === undefined) break
    const oldestBytes = measureCodevalancheDesktopPtyChunk(oldest)
    if (isPending) {
      buffer.pendingBytes -= oldestBytes
      // Only the live window reports drops: scrollback eviction is normal
      // ring behaviour, whereas a pending drop means the renderer genuinely
      // could not keep up and the user is missing bytes that existed.
      buffer.pendingDrops.droppedBytes += oldestBytes
      buffer.pendingDrops.droppedChunks += 1
      buffer.totalDrops.droppedBytes += oldestBytes
      buffer.totalDrops.droppedChunks += 1
    } else {
      buffer.scrollbackBytes -= oldestBytes
    }
  }
}

export type CodevalancheDesktopPtyDrain = {
  data: string
  seq: number
  drops: CodevalancheDesktopPtyDropAccounting | null
}

/**
 * Drains the live window into a single frame and clears pending drop
 * accounting. Returns `null` when there is nothing to send, so a quiet
 * session costs no IPC traffic.
 */
export function drainCodevalancheDesktopPtyOutput(
  buffer: CodevalancheDesktopPtyOutputBuffer,
): CodevalancheDesktopPtyDrain | null {
  const hasDrops = buffer.pendingDrops.droppedBytes > 0
  if (buffer.pending.length === 0 && !hasDrops) return null

  const data = buffer.pending.join("")
  const drops = hasDrops ? { ...buffer.pendingDrops } : null

  buffer.pending = []
  buffer.pendingBytes = 0
  buffer.pendingDrops = { droppedBytes: 0, droppedChunks: 0 }

  return { data, seq: buffer.seq, drops }
}

/**
 * The visible marker for dropped output. This string is what makes a gap
 * legible to the user instead of the terminal quietly lying about what a
 * process printed.
 */
export function formatCodevalancheDesktopPtyTruncationNotice(
  drops: CodevalancheDesktopPtyDropAccounting,
): string {
  if (drops.droppedBytes <= 0) return ""
  return `\r\n[Codevalanche: ${formatBytes(drops.droppedBytes)} of output dropped to keep the terminal responsive]\r\n`
}

function formatBytes(bytes: number): string {
  return formatSharedBytes(bytes, { asciiUnits: true, minimumFractionDigits: bytes >= 1024 ? 1 : 0 })
}
