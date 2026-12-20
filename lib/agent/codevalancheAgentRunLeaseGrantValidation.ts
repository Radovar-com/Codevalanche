export type CodevalancheRunLeaseGrant = {
  ownerId: string
  previousOwnerId: string | null
  acquiredAt: string
  heartbeatAt: string
  expiresAt: string
  previousHeartbeatAt: string | null
  previousExpiresAt: string | null
  reason: "acquired" | "renewed" | "takeover"
}

type CodevalancheRunLeaseGrantLike = {
  ownerId?: unknown
  previousOwnerId?: unknown
  acquiredAt?: unknown
  heartbeatAt?: unknown
  expiresAt?: unknown
  reason?: unknown
}

export function validateCodevalancheRunLeaseGrantPayload(payload: unknown, seq: number): string[] {
  const errors: string[] = []
  const grant = payload as CodevalancheRunLeaseGrantLike | null
  if (!grant || typeof grant !== "object") return [`invalid_codevalanche_run_lease_grant:${seq}`]
  if (!isNonEmptyString(grant.ownerId)) errors.push(`missing_lease_owner:${seq}`)
  if (!isNonEmptyString(grant.acquiredAt)) errors.push(`missing_lease_acquired_at:${seq}`)
  if (!isNonEmptyString(grant.heartbeatAt)) errors.push(`missing_lease_heartbeat_at:${seq}`)
  if (!isNonEmptyString(grant.expiresAt)) errors.push(`missing_lease_expires_at:${seq}`)
  if (!["acquired", "renewed", "takeover"].includes(String(grant.reason || ""))) {
    errors.push(`invalid_lease_reason:${seq}`)
  }
  if (grant.reason === "takeover" && !isNonEmptyString(grant.previousOwnerId)) {
    errors.push(`missing_takeover_previous_owner:${seq}`)
  }
  return errors
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}
