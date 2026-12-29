import type { CodevalancheAgentClaimWaiverGrant } from "./codevalancheAgentClaimWaiverTypes.ts"
import type { CodevalancheAgentStudioProofClaim } from "./codevalancheAgentStudioProjection.ts"
import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"

export function applyProofClaimWaivers(
  claims: CodevalancheAgentStudioProofClaim[],
  waivers: readonly CodevalancheAgentClaimWaiverGrant[],
): CodevalancheAgentStudioProofClaim[] {
  if (waivers.length === 0) return claims
  const waiverByClaimId = new Map(waivers.map((waiver) => [waiver.claimId, waiver]))
  return claims.map((claim) => {
    const waiver = waiverByClaimId.get(claim.id)
    if (!waiver || claim.status === "failed") return claim
    const actor = `${waiver.actor.kind}:${waiver.actor.id}`
    return {
      ...claim,
      status: "verified",
      waiver,
      evidenceRefs: [...claim.evidenceRefs, `claim_waiver:${waiver.claimId}`],
      note: `Waived by ${actor}: ${waiver.reason}`,
    }
  })
}

export function sanitizeProjectionClaimWaiver(waiver: CodevalancheAgentClaimWaiverGrant): CodevalancheAgentClaimWaiverGrant {
  return {
    claimId: redactCodevalancheAgentStudioProjectionText(waiver.claimId),
    reason: redactCodevalancheAgentStudioProjectionText(waiver.reason),
    actor: {
      id: redactCodevalancheAgentStudioProjectionText(waiver.actor.id),
      kind: waiver.actor.kind,
    },
    createdAt: waiver.createdAt,
  }
}

export function readClaimWaiverDetail(payload: Record<string, unknown> | null): string | null {
  const claimId = typeof payload?.claimId === "string" ? payload.claimId : null
  const reason = typeof payload?.reason === "string" ? payload.reason : null
  return claimId && reason ? `${claimId} - ${reason}` : claimId || reason
}
