/** Frozen reader: the product reads this output in Rust. Change it only with the wire itself. */
import { AUTOMATION_DELIVERY_PROTOCOL_VERSION } from "../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { isRecord } from "../../../lib/isRecord.ts"

const REFUSAL_CODES = new Set([
  "active_lease_exists",
  "activation_required",
  "authority_capacity_exhausted",
  "authority_disabled",
  "authority_id_invalid",
  "authority_identity_mismatch",
  "authority_not_found",
  "automation_id_invalid",
  "clock_invalid",
  "clock_regressed",
  "definition_fingerprint_invalid",
  "fingerprint_invalid",
  "frame_malformed",
  "frame_oversize",
  "frame_read_failed",
  "generation_exhausted",
  "lease_expired",
  "lease_owner_invalid",
  "legacy_reconciliation_required",
  "legacy_run_id_invalid",
  "lock_timeout",
  "lock_unavailable",
  "manual_source_invalid",
  "projection_capacity_exhausted",
  "projection_fingerprint_mismatch",
  "projection_id_invalid",
  "projection_invalid",
  "projection_not_found",
  "projection_regressed",
  "protocol_version_unsupported",
  "request_id_invalid",
  "retry_capacity_exhausted",
  "retry_policy_invalid",
  "schedule_invalid",
  "schedule_unresolvable",
  "sequence_exhausted",
  "stale_fence",
  "state_capacity_exhausted",
  "state_corrupt",
  "state_oversize",
  "state_replace_failed",
  "state_root_invalid",
  "state_root_unavailable",
  "state_serialize_failed",
  "state_unavailable",
  "state_write_failed",
  "time_zone_invalid",
  "workspace_digest_invalid",
])

const AUTHORITY_ID = /^adv1:[0-9a-f]{64}:[A-Za-z0-9_.-]{1,128}$/u
const DELIVERY_KINDS = new Set(["scheduled", "catch_up", "retry", "manual"])
const OUTCOMES = new Set(["success", "no_findings", "waiting_review", "failed", "canceled"])

export function readCodevalancheDesktopAutomationDeliveryResponse(
  value: unknown,
): Record<string, any> | null {
  if (!isRecord(value) || value.protocolVersion !== AUTOMATION_DELIVERY_PROTOCOL_VERSION) {
    return null
  }
  if (!isBoundedString(value.requestId, 128)) return null
  if (value.type === "refusal") {
    const resumes = value.code === "clock_regressed" && "resumeAtMs" in value
    if (!hasExactKeys(value, resumes ? ["protocolVersion", "requestId", "type", "code", "resumeAtMs"] : ["protocolVersion", "requestId", "type", "code"])) return null
    // A JavaScript Date reaches 8.64e15 ms; a mark past it cannot be shown as a time (Sol R1).
    if (resumes && (!Number.isSafeInteger(value.resumeAtMs) || (value.resumeAtMs as number) < 0 || (value.resumeAtMs as number) > 8.64e15)) return null
    if (typeof value.code !== "string" || !REFUSAL_CODES.has(value.code)) {
      return null
    }
    return value
  }
  if (value.type !== "result" || !hasExactKeys(value, ["protocolVersion", "requestId", "type", "result"])) {
    return null
  }
  const result = readResult(value.result)
  if (!result) return null
  return { protocolVersion: AUTOMATION_DELIVERY_PROTOCOL_VERSION, requestId: value.requestId, type: "result", result }
}

function readResult(value: unknown): Record<string, any> | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null
  switch (value.kind) {
    case "clock_deadlines":
      return hasExactKeys(value, ["kind", "authorityId", "authorityPresent", "activeLease", "retryDeadlines", "deferredAtMs", "cooldownUntilMs"])
        && isAuthorityId(value.authorityId) && typeof value.authorityPresent === "boolean" && typeof value.activeLease === "boolean"
        && (value.deferredAtMs === null || isTimestamp(value.deferredAtMs)) && (value.cooldownUntilMs === null || isTimestamp(value.cooldownUntilMs))
        && Array.isArray(value.retryDeadlines) && value.retryDeadlines.every(row => isRecord(row) && hasExactKeys(row, ["rootOccurrenceId", "dueAtMs"])
          && isBoundedString(row.rootOccurrenceId, 512) && isTimestamp(row.dueAtMs))
        ? value : null
    case "run_references":
      return hasExactKeys(value, ["kind", "authorityId", "stateEpoch", "authorityPresent", "referencedRunIds"]) && isAuthorityId(value.authorityId)
        && typeof value.stateEpoch === "string" && /^[0-9a-f]{24}$/u.test(value.stateEpoch) && typeof value.authorityPresent === "boolean"
        && Array.isArray(value.referencedRunIds) && value.referencedRunIds.length <= 256
        && value.referencedRunIds.every(runId => isBoundedString(runId, 160) && runId.trim() === runId && !Array.from(runId).some(character => {
          const code = character.codePointAt(0)!
          return code <= 31 || (code >= 127 && code <= 159)
        }))
        && new Set(value.referencedRunIds).size === value.referencedRunIds.length
        ? value : null
    case "definition_references":
      return hasExactKeys(value, ["kind", "authorityId", "storeId", "currentRevision", "currentDefinitionFingerprint", "referencedFingerprints"])
        && isAuthorityId(value.authorityId)
        && typeof value.storeId === "string" && /^[0-9a-f]{24}$/u.test(value.storeId)
        && (value.currentRevision === null ? value.currentDefinitionFingerprint === null
          : Number.isSafeInteger(value.currentRevision) && Number(value.currentRevision) >= 1 && isSha256(value.currentDefinitionFingerprint))
        && Array.isArray(value.referencedFingerprints) && value.referencedFingerprints.length <= 256
        && value.referencedFingerprints.every(isSha256)
        && new Set(value.referencedFingerprints).size === value.referencedFingerprints.length
        ? value : null
    case "authority_upserted":
      return hasExactKeys(value, ["kind", "authorityId", "activationRequired"])
        && isAuthorityId(value.authorityId)
        && typeof value.activationRequired === "boolean"
        ? value
        : null
    case "authority_activated":
    case "authority_disabled":
    case "no_due":
      return hasExactKeys(value, ["kind", "authorityId"]) && isAuthorityId(value.authorityId)
        ? value
        : null
    case "authority_retired":
      return hasExactKeys(value, ["kind", "authorityId", "droppedProjections"]) && isAuthorityId(value.authorityId)
        && isCount(value.droppedProjections)
        ? value
        : null
    case "delivery_claimed":
    case "heartbeat_accepted": {
      if (!hasExactKeys(value, ["kind", "lease"])) return null
      const lease = readLease(value.lease)
      return lease ? { kind: value.kind, lease } : null
    }
    case "occurrence_skipped":
      return hasExactKeys(value, ["kind", "authorityId", "scheduledForMs", "skipReason"])
        && isAuthorityId(value.authorityId)
        && isTimestamp(value.scheduledForMs)
        && isBoundedString(value.skipReason, 128)
        ? value
        : null
    case "delivery_completed":
      return hasExactKeys(value, ["kind", "authorityId", "deliveryId", "outcome", "retryScheduledForMs"])
        && isAuthorityId(value.authorityId)
        && isBoundedString(value.deliveryId, 256)
        && typeof value.outcome === "string"
        && OUTCOMES.has(value.outcome)
        && (value.retryScheduledForMs === null || isTimestamp(value.retryScheduledForMs))
        ? value
        : null
    case "reconciled":
      return hasExactKeys(value, ["kind", "expired", "retryExpired"])
        && isCount(value.expired)
        && isCount(value.retryExpired)
        ? value
        : null
    case "projection_acknowledged":
      return hasExactKeys(value, ["kind", "projectionId"]) && isBoundedString(value.projectionId, 256)
        ? value
        : null
    case "projection_peeked": {
      if (!hasExactKeys(value, ["kind", "projection"])) return null
      if (value.projection === null) return value
      const projection = readProjectionEvent(value.projection)
      return projection ? { kind: "projection_peeked", projection } : null
    }
    case "authority_snapshot":
      return hasExactKeys(value, [
        "kind",
        "authorityCount",
        "activeDeliveryId",
        "retrySourceCount",
        "unackedProjectionCount",
        "clockHighWaterMs",
      ])
        && isCount(value.authorityCount)
        && (value.activeDeliveryId === null || isBoundedString(value.activeDeliveryId, 256))
        && isCount(value.retrySourceCount)
        && isCount(value.unackedProjectionCount)
        && Number.isSafeInteger(value.clockHighWaterMs)
        ? value
        : null
    default:
      return null
  }
}

function readProjectionEvent(value: unknown): Record<string, any> | null {
  if (!isRecord(value) || !hasExactKeys(value, [
    "projectionId",
    "kind",
    "authorityId",
    "deliveryId",
    "runId",
    "scheduledForMs",
    "skipReason",
    "outcome",
    "interruptedByRestart",
    "completionSource",
    "occurredAtMs",
    "lease",
  ])) return null
  if (!isBoundedString(value.projectionId, 256)
    || !isAuthorityId(value.authorityId)
    || !isTimestamp(value.occurredAtMs)) return null
  if (value.kind === "delivery_claimed") {
    const lease = readLease(value.lease)
    return lease
      && isBoundedString(value.deliveryId, 256)
      && isBoundedString(value.runId, 256)
      && (value.scheduledForMs === null || isTimestamp(value.scheduledForMs))
      && value.skipReason === null
      && value.outcome === null
      && value.interruptedByRestart === false
      && value.completionSource === null
      && value.authorityId === lease.authorityId
      && value.deliveryId === lease.deliveryId
      && value.runId === lease.runId
      && value.scheduledForMs === (lease.identity.type === "schedule" ? lease.identity.scheduledForMs : null)
      && value.occurredAtMs === lease.claimedAtMs
      ? { ...value, lease }
      : null
  }
  if (value.kind === "occurrence_skipped") {
    return value.deliveryId === null
      && value.runId === null
      && isTimestamp(value.scheduledForMs)
      && ["previous_run_running", "cooldown", "misfire_policy"].includes(String(value.skipReason))
      && value.outcome === null
      && value.interruptedByRestart === false
      && value.completionSource === null
      && value.lease === null
      ? value
      : null
  }
  if (value.kind === "delivery_terminal") {
    const source = value.completionSource
    const sourceCoherent = source === "explicit_terminal"
      ? value.deliveryId !== null && value.interruptedByRestart === false
      : source === "lease_expiry"
        ? value.deliveryId !== null && value.interruptedByRestart === true && value.outcome === "failed"
        : source === "legacy_reconciliation"
          ? value.deliveryId === null && value.interruptedByRestart === true && value.outcome === "failed"
          : false
    return sourceCoherent
      && (value.deliveryId === null || isBoundedString(value.deliveryId, 256))
      && isBoundedString(value.runId, 256)
      && (value.scheduledForMs === null || isTimestamp(value.scheduledForMs))
      && value.skipReason === null
      && typeof value.outcome === "string"
      && OUTCOMES.has(value.outcome)
      && value.lease === null
      ? value
      : null
  }
  if (value.kind === "retry_expired") {
    return isBoundedString(value.deliveryId, 256)
      && isBoundedString(value.runId, 256)
      && value.scheduledForMs === null
      && value.skipReason === "retry_source_ttl"
      && value.outcome === null
      && value.interruptedByRestart === false
      && value.completionSource === "retry_expiry"
      && value.lease === null
      ? value
      : null
  }
  return null
}

function readLease(value: unknown): Record<string, any> | null {
  if (!isRecord(value) || !hasExactKeys(value, [
    "authorityId",
    "claimId",
    "leaseOwnerId",
    "deliveryId",
    "runId",
    "deliveryKind",
    "identity",
    "rootOccurrenceId",
    "definitionFingerprint",
    "retryPolicy",
    "claimedAtMs",
    "heartbeatAtMs",
    "leaseExpiresAtMs",
  ])) return null
  if (!isAuthorityId(value.authorityId)
    || !isBoundedString(value.claimId, 256)
    || !isBoundedString(value.leaseOwnerId, 256)
    || !isBoundedString(value.deliveryId, 256)
    || !isBoundedString(value.runId, 256)
    || !isSha256(value.definitionFingerprint)
    || typeof value.deliveryKind !== "string"
    || !DELIVERY_KINDS.has(value.deliveryKind)
    || !isTimestamp(value.claimedAtMs)
    || !isTimestamp(value.heartbeatAtMs)
    || !isTimestamp(value.leaseExpiresAtMs)
    || value.heartbeatAtMs < value.claimedAtMs
    || value.leaseExpiresAtMs < value.heartbeatAtMs) return null
  const nativePair = readNativeDeliveryPair(value.deliveryId, value.runId)
  if (!nativePair || value.claimId !== `${nativePair.epoch}:${nativePair.generationText}`) return null
  const identity = readIdentity(value.identity, value.authorityId)
  if (!identity) return null
  const retryPolicy = readRetryPolicy(value.retryPolicy)
  if (!retryPolicy || !isBoundedString(value.rootOccurrenceId, 512)) return null
  const expectedIdentity = value.deliveryKind === "retry"
    ? "retry"
    : value.deliveryKind === "manual"
      ? "manual"
      : "schedule"
  if (identity.type !== expectedIdentity) return null
  const expectedRoot = identity.type === "schedule"
    ? `sched:${value.authorityId}:${identity.scheduledForMs}`
    : identity.type === "manual"
      ? `manual:${value.authorityId}:${identity.invocationSequence}`
      : identity.rootOccurrenceId
  if (value.rootOccurrenceId !== expectedRoot) return null
  if (identity.type === "retry") {
    const sourcePair = readNativeDeliveryPair(identity.sourceDeliveryId, identity.sourceRunId)
    if (!sourcePair
      || sourcePair.epoch !== nativePair.epoch
      || sourcePair.generation >= nativePair.generation
      || retryPolicy.strategy === "none"
      || identity.attempt > retryPolicy.maxAttempts) return null
  }
  return { ...value, identity, retryPolicy }
}

function readRetryPolicy(value: unknown): Record<string, any> | null {
  if (!isRecord(value) || !hasExactKeys(value, [
    "strategy",
    "maxAttempts",
    "baseDelayMs",
    "maxDelayMs",
    "retryCanceled",
  ])) return null
  if (!["none", "fixed", "exponential"].includes(String(value.strategy))
    || !Number.isSafeInteger(value.maxAttempts)
    || Number(value.maxAttempts) < 1
    || Number(value.maxAttempts) > 64
    || !Number.isSafeInteger(value.baseDelayMs)
    || Number(value.baseDelayMs) <= 0
    || !Number.isSafeInteger(value.maxDelayMs)
    || Number(value.maxDelayMs) < Number(value.baseDelayMs)
    || typeof value.retryCanceled !== "boolean"
    || (value.strategy === "none" && value.maxAttempts !== 1)) return null
  return value
}

function readIdentity(value: unknown, authorityId: string): Record<string, any> | null {
  if (!isRecord(value) || value.authorityId !== authorityId) return null
  if (value.type === "schedule") {
    return hasExactKeys(value, ["type", "authorityId", "scheduledForMs"]) && isTimestamp(value.scheduledForMs)
      ? value
      : null
  }
  if (value.type === "retry") {
    return hasExactKeys(value, ["type", "authorityId", "rootOccurrenceId", "sourceDeliveryId", "sourceRunId", "attempt"])
      && isBoundedString(value.rootOccurrenceId, 512)
      && isBoundedString(value.sourceDeliveryId, 256)
      && isBoundedString(value.sourceRunId, 256)
      && readNativeDeliveryPair(value.sourceDeliveryId, value.sourceRunId) !== null
      && Number.isSafeInteger(value.attempt)
      && Number(value.attempt) >= 2
      && Number(value.attempt) <= 64
      ? value
      : null
  }
  if (value.type === "manual") {
    return hasExactKeys(value, ["type", "authorityId", "invocationSequence", "manualOfRunId"])
      && Number.isSafeInteger(value.invocationSequence)
      && Number(value.invocationSequence) > 0
      && (value.manualOfRunId === null || isBoundedString(value.manualOfRunId, 256))
      ? value
      : null
  }
  return null
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort()
  const sorted = [...expected].sort()
  return keys.length === sorted.length && keys.every((key, index) => key === sorted[index])
}

function isBoundedString(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximum
}

function isAuthorityId(value: unknown): value is string {
  return typeof value === "string" && AUTHORITY_ID.test(value)
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value)
}

function readNativeDeliveryPair(
  deliveryId: string,
  runId: string,
): { readonly epoch: string; readonly generation: bigint; readonly generationText: string } | null {
  const delivery = /^adelv1_([0-9a-f]{24})_([1-9][0-9]*)$/u.exec(deliveryId)
  const run = /^arun_native_([0-9a-f]{24})_([1-9][0-9]*)$/u.exec(runId)
  if (!delivery || !run) return null
  const epoch = delivery[1]
  const generationText = delivery[2]
  if (!epoch
    || !generationText
    || epoch !== run[1]
    || generationText !== run[2]) return null
  const generation = BigInt(generationText)
  if (generation > BigInt("18446744073709551615")) return null
  return {
    epoch,
    generation,
    generationText,
  }
}

function isTimestamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}
