import type { CodevalancheAgentClaimWaiverGrant } from "./codevalancheAgentClaimWaiverTypes.ts"
export type { CodevalancheAgentClaimWaiverGrant }

export function sanitizeCodevalancheAgentClaimWaiverGrant(
  input: CodevalancheAgentClaimWaiverGrant,
): CodevalancheAgentClaimWaiverGrant {
  return {
    claimId: sanitizeCodevalancheAgentClaimWaiverText(input.claimId),
    reason: sanitizeCodevalancheAgentClaimWaiverText(input.reason),
    actor: {
      id: sanitizeCodevalancheAgentClaimWaiverText(input.actor.id),
      kind: input.actor.kind,
    },
    createdAt: input.createdAt,
  }
}

export function upsertCodevalancheAgentClaimWaiverGrant(
  waivers: readonly CodevalancheAgentClaimWaiverGrant[],
  next: CodevalancheAgentClaimWaiverGrant,
): CodevalancheAgentClaimWaiverGrant[] {
  return [
    ...waivers.filter((waiver) => waiver.claimId !== next.claimId),
    cloneCodevalancheAgentClaimWaiverGrant(next),
  ]
}

export function cloneCodevalancheAgentClaimWaiverGrant(input: CodevalancheAgentClaimWaiverGrant): CodevalancheAgentClaimWaiverGrant {
  return { ...input, actor: { ...input.actor } }
}

export function validateCodevalancheAgentClaimWaiverGrantPayload(value: unknown, seq: number): string[] {
  const payload = value as Partial<CodevalancheAgentClaimWaiverGrant> | null
  const errors: string[] = []
  if (typeof payload?.claimId !== "string" || !payload.claimId.trim()) errors.push(`claim_waiver_missing_claim:${seq}`)
  if (typeof payload?.reason !== "string" || !payload.reason.trim()) errors.push(`claim_waiver_missing_reason:${seq}`)
  if (typeof payload?.createdAt !== "string" || !payload.createdAt.trim()) errors.push(`claim_waiver_missing_created_at:${seq}`)
  if (!payload?.actor || typeof payload.actor.id !== "string" || !payload.actor.id.trim()) errors.push(`claim_waiver_missing_actor:${seq}`)
  if (payload?.actor && payload.actor.kind !== "local_user" && payload.actor.kind !== "service_account" && payload.actor.kind !== "remote_user") {
    errors.push(`claim_waiver_invalid_actor:${seq}`)
  }
  return errors
}

function sanitizeCodevalancheAgentClaimWaiverText(value: string): string {
  return String(value)
    .trim()
    .replace(/\b((?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)[^\s;]+/gi, "$1[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "[REDACTED]")
    .replace(/\bghp_[A-Za-z0-9_-]{6,}/g, "[REDACTED]")
}
