/**
 * The server instance identity and protocol epoch a transport cursor carries,
 * the wire frames for a gap or a thinned view, and the backlog page bound.
 *
 * The two halves have deliberately OPPOSITE durability rules, and getting either
 * one backwards silently defeats the fence:
 *
 *   serverInstanceId — per PROCESS. A restart is a NEW instance. That is the
 *     entire point: an in-memory history (subscriber tables, live windows,
 *     sequence counters) does not survive a restart, so a cursor minted before
 *     it must never be used as a replay origin after it. Persisting this value
 *     would make every restart look like a resumable continuation, which is the
 *     exact bug the fence exists to prevent.
 *
 *   epoch — MONOTONE and DURABLE across restarts. It is the tiebreaker that
 *     tells a client which of two histories is newer. If it reset to 1 on every
 *     restart, a client holding epoch 9 would meet a server advertising epoch 1
 *     and read it as `protocol_epoch_regressed` (a refusal) forever. Durable and
 *     strictly increasing is what makes "the server was rolled back" detectable
 *     at all.
 *
 * This module is PURE and portable (no node builtins, no DOM, no React) so a
 * React Native client can import it unchanged. It stores nothing: a server
 * supplies its own durable, monotone epoch (the node-only store that once did
 * this had no caller and was removed).
 */

import {
  CodevalancheTransportError,
  assertCodevalancheTransportEpoch,
  assertCodevalancheTransportRevision,
  isCodevalancheTransportEpoch,
  isCodevalancheTransportIdentity,
  isCodevalancheTransportRevision,
  isPlainCodevalancheTransportRecord,
} from "./contracts.ts"
import type { CodevalancheTransportGap } from "./fence.ts"

/** Wire event names for the transport plane. */
export const CODEVALANCHE_TRANSPORT_FRAME_TYPES = [
  "transport_hello",
  "transport_gap",
  "transport_degraded",
] as const

export type CodevalancheTransportFrameType = typeof CODEVALANCHE_TRANSPORT_FRAME_TYPES[number]

export type CodevalancheTransportDegraded = Readonly<{
  /** Count of best-effort frames withheld from a reader that could not keep up. */
  droppedCount: number
  /** Highest revision withheld. Zero means nothing was withheld. */
  droppedThroughRevision: number
  /** Always this: the durable record is intact, only the live view was thinned. */
  recovery: "view_thinned_durable_intact"
}>

/**
 * Mints a server instance id. Random, not derived from anything stable: two
 * processes started from the same directory at the same moment must not collide
 * onto the same identity, and a restart must not be able to reproduce the
 * previous id.
 */
export function mintCodevalancheTransportServerInstanceId(): string {
  const bytes = new Uint8Array(16)
  const source = (globalThis as { crypto?: Crypto }).crypto
  if (!source || typeof source.getRandomValues !== "function") {
    throw new CodevalancheTransportError("transport_invalid_server_instance_id", {
      reason: "no_secure_random_source",
    })
  }
  source.getRandomValues(bytes)
  let hex = ""
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0")
  // `csi_` keeps the value greppable and guarantees the leading character is in
  // the identity charset even if the first hex nibble were ever changed.
  return `csi_${hex}`
}

// Minted once per module instantiation. A process that reloads this module gets
// a new identity, which is the correct reading of "new process, new history".
let processServerInstanceId: string | null = null

export function getCodevalancheTransportProcessServerInstanceId(): string {
  if (!processServerInstanceId) processServerInstanceId = mintCodevalancheTransportServerInstanceId()
  return processServerInstanceId
}

/**
 * Pure monotone epoch advance. `previous` is whatever was read back from durable
 * storage — possibly absent, possibly corrupt, possibly hostile. A value that
 * cannot be trusted is NOT treated as "start from 1": that would move the epoch
 * BACKWARDS relative to clients that already observed a higher one. Unreadable
 * storage is a typed error, and the caller decides.
 */
export function advanceCodevalancheTransportEpoch(previous: unknown): number {
  if (previous === null || previous === undefined) return 1
  if (!isCodevalancheTransportEpoch(previous)) {
    throw new CodevalancheTransportError("transport_invalid_epoch", {
      value: typeof previous === "number" ? previous : typeof previous,
    })
  }
  const next = previous + 1
  if (!isCodevalancheTransportEpoch(next)) {
    throw new CodevalancheTransportError("transport_invalid_epoch", { value: next })
  }
  return next
}

function encodeFrame(type: CodevalancheTransportFrameType, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
}

export function encodeCodevalancheTransportGapFrame(gap: CodevalancheTransportGap): string {
  return encodeFrame("transport_gap", gap)
}

export function encodeCodevalancheTransportDegradedFrame(degraded: CodevalancheTransportDegraded): string {
  return encodeFrame("transport_degraded", degraded)
}

/**
 * Reads a gap frame back off the wire.
 *
 * `recovery` is validated rather than defaulted. A gap frame whose recovery
 * verb is missing or unknown is NOT read as `snapshot_required`: inventing the
 * recovery would make an unparseable frame look like a handled one, and the
 * client would "repair" a hole it never actually understood. Unknown shape
 * returns `null`, and a null gap is handled by the caller as an unreadable
 * transport frame — never as "no gap".
 */
export function parseCodevalancheTransportGapFrameData(raw: unknown): CodevalancheTransportGap | null {
  let value: unknown = raw
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!isPlainCodevalancheTransportRecord(value)) return null
  const { fromRevision, toRevision, count, recovery } = value
  if (recovery !== "snapshot_required") return null
  if (!isCodevalancheTransportRevision(fromRevision) || fromRevision === 0) return null
  if (!isCodevalancheTransportRevision(toRevision) || toRevision < fromRevision) return null
  if (!isCodevalancheTransportRevision(count) || count !== toRevision - fromRevision + 1) return null
  return Object.freeze({
    fromRevision,
    toRevision,
    count,
    recovery: "snapshot_required" as const,
  })
}

/** Reads a degraded frame back off the wire. Same rule: unknown shape is null. */
export function parseCodevalancheTransportDegradedFrameData(
  raw: unknown,
): CodevalancheTransportDegraded | null {
  let value: unknown = raw
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!isPlainCodevalancheTransportRecord(value)) return null
  const { droppedCount, droppedThroughRevision, recovery } = value
  if (recovery !== "view_thinned_durable_intact") return null
  if (!isCodevalancheTransportRevision(droppedCount)) return null
  if (!isCodevalancheTransportRevision(droppedThroughRevision)) return null
  return Object.freeze({
    droppedCount,
    droppedThroughRevision,
    recovery: "view_thinned_durable_intact" as const,
  })
}

export function isCodevalancheTransportFrameType(value: unknown): value is CodevalancheTransportFrameType {
  return (CODEVALANCHE_TRANSPORT_FRAME_TYPES as readonly string[]).includes(value as string)
}

/**
 * Decides whether a requested backlog fits in one page.
 *
 * Returning the whole tail because it happens to be on local disk is the
 * unbounded-replay defect: the producer enqueues every frame in one tick and the
 * bound that was supposed to protect a slow reader never applies. Over-page
 * backlogs get a NAMED range instead — the same `snapshot_required` gap the
 * client-side fence in `fence.ts` already models — so the client re-snapshots
 * knowing exactly what it did not receive.
 */
export function planCodevalancheTransportBacklogPage(input: {
  afterRevision: number
  head: number
  pageSize: number
}): { fits: true; count: number } | { fits: false; gap: CodevalancheTransportGap } {
  assertCodevalancheTransportRevision(input.afterRevision)
  assertCodevalancheTransportRevision(input.head)
  if (!isCodevalancheTransportRevision(input.pageSize) || input.pageSize < 1) {
    throw new CodevalancheTransportError("transport_channel_invalid_capacity", {
      value: typeof input.pageSize === "number" ? input.pageSize : typeof input.pageSize,
    })
  }
  const count = Math.max(0, input.head - input.afterRevision)
  if (count <= input.pageSize) return { fits: true, count }
  return {
    fits: false,
    gap: Object.freeze({
      fromRevision: input.afterRevision + 1,
      toRevision: input.head,
      count,
      recovery: "snapshot_required" as const,
    }),
  }
}
