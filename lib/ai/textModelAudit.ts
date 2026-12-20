import { resolveCurrentAuditActor } from "../observability/auditEvents.ts"

export function resolveCurrentAiUsageActor() {
  const actor = resolveCurrentAuditActor()
  return {
    tenantId: actor.tenantId || "unknown",
    userId: actor.userId || "unknown",
  }
}
