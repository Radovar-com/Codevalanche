/**
 * Shared contracts for the Codevalanche remote/mobile transport core.
 *
 * This module is pure data-plane logic: no server, no UI, no I/O, no timers.
 * It is the protocol core a remote or mobile client needs in order to reconnect
 * safely, and it is deliberately written so a React Native client can import it
 * unchanged (no DOM, no node builtins, no React).
 *
 * Relationship to what already exists — this layer does NOT introduce a second
 * resume mechanism:
 *
 *   - `lib/agent/codevalancheAgentProtocolDeliveryProjection.ts` already detects
 *     sequence gaps fail-closed and emits `lagged` with
 *     `recovery: "durable_replay_required"`.
 *   - `lib/agent/codevalancheAgentEventDeliveryQos.ts` already classifies every event
 *     as `required` or `best_effort`.
 *
 * Those mechanisms answer "may this cursor be replayed against THIS run's
 * journal". They all assume the client is talking to the same server process
 * that minted the cursor. A remote or mobile client cannot assume that: the
 * server may have restarted, been redeployed, been restored from a backup, or
 * be a different instance behind the same address. This module is the fence in
 * FRONT of the existing resume path — it decides whether a cursor may be
 * presented at all. When it says `resume_from_cursor`, the existing journal
 * resolver still gets the final word and may still refuse.
 */

export const CODEVALANCHE_TRANSPORT_CONTRACT_VERSION = 1

/**
 * Server instance ids and other transport identities are restricted to a
 * charset that excludes `:` and whitespace so the wire cursor
 * `"<serverInstanceId>:<epoch>:<revision>"` is unambiguous to parse. An
 * identity that does not match is not "cleaned up" — it is rejected.
 */
const TRANSPORT_IDENTITY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

export const CODEVALANCHE_TRANSPORT_ERROR_CODES = [
  "transport_invalid_server_instance_id",
  "transport_invalid_epoch",
  "transport_invalid_revision",
  "transport_invalid_cursor",
  "transport_stream_gap",
  "transport_stream_fenced",
  "transport_illegal_connection_transition",
  "transport_queue_invalid_capacity",
  "transport_queue_invalid_command",
  "transport_queue_full",
  "transport_queue_idempotency_conflict",
  "transport_queue_entry_not_found",
  "transport_queue_illegal_state_transition",
  "transport_queue_corrupt_snapshot",
  "transport_channel_invalid_capacity",
] as const

export type CodevalancheTransportErrorCode = typeof CODEVALANCHE_TRANSPORT_ERROR_CODES[number]

export type CodevalancheTransportErrorDetail = Readonly<Record<string, string | number | null>>

/**
 * Every failure in this module is a typed error carrying a machine code. The
 * message is derived from the code plus sorted detail pairs so it is stable and
 * greppable, matching the existing repo idiom
 * (`codevalanche_agent_protocol_projection_sequence_gap:<expected>:<observed>`).
 */
export class CodevalancheTransportError extends Error {
  readonly code: CodevalancheTransportErrorCode
  readonly detail: CodevalancheTransportErrorDetail

  constructor(code: CodevalancheTransportErrorCode, detail: CodevalancheTransportErrorDetail = {}) {
    const pairs = Object.keys(detail)
      .sort()
      .map((key) => `${key}=${String(detail[key])}`)
    super(pairs.length > 0 ? `${code}:${pairs.join(":")}` : code)
    this.name = "CodevalancheTransportError"
    this.code = code
    this.detail = Object.freeze({ ...detail })
  }
}

export function isCodevalancheTransportError(
  value: unknown,
  code?: CodevalancheTransportErrorCode,
): value is CodevalancheTransportError {
  if (!(value instanceof CodevalancheTransportError)) return false
  return code === undefined || value.code === code
}

export function isCodevalancheTransportIdentity(value: unknown): value is string {
  return typeof value === "string" && TRANSPORT_IDENTITY_PATTERN.test(value)
}

export function assertCodevalancheTransportServerInstanceId(value: unknown): asserts value is string {
  if (!isCodevalancheTransportIdentity(value)) {
    throw new CodevalancheTransportError("transport_invalid_server_instance_id", {
      value: typeof value === "string" ? value : typeof value,
    })
  }
}

/** Protocol epochs start at 1. Epoch 0 is not a valid epoch, it is a missing one. */
export function isCodevalancheTransportEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
}

export function assertCodevalancheTransportEpoch(value: unknown): asserts value is number {
  if (!isCodevalancheTransportEpoch(value)) {
    throw new CodevalancheTransportError("transport_invalid_epoch", {
      value: typeof value === "number" ? value : typeof value,
    })
  }
}

/**
 * A revision is the transport-level stream position. On the Studio plane this
 * is the journal `seq` carried on the SSE `id:` line; on the desktop plane it
 * is `CodevalancheAgentEvent.seq`. Revision 0 means "nothing observed yet" and is
 * valid for a fresh snapshot.
 */
export function isCodevalancheTransportRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

export function assertCodevalancheTransportRevision(value: unknown): asserts value is number {
  if (!isCodevalancheTransportRevision(value)) {
    throw new CodevalancheTransportError("transport_invalid_revision", {
      value: typeof value === "number" ? value : typeof value,
    })
  }
}

export function assertCodevalancheTransportCapacity(
  value: unknown,
  code: Extract<
    CodevalancheTransportErrorCode,
    "transport_queue_invalid_capacity" | "transport_channel_invalid_capacity"
  >,
): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new CodevalancheTransportError(code, {
      value: typeof value === "number" ? value : typeof value,
    })
  }
}

export function isPlainCodevalancheTransportRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
