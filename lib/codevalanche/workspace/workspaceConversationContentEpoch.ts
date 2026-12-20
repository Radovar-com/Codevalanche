import { getEnvironment } from '../../config/environment.ts'
import {
  readExistingServerConversationTurnLedgerSnapshotVersioned,
} from "./conversationTurnLedger.ts"
import {
  type CodevalancheConversationCanonicalEvidence,
} from "./conversationContentProjection.ts"
import { resolveCodevalancheConversationTurnContextOsRoot } from "./conversationTurnLedgerAgentLoopIntegration.ts"

/**
 * Best-effort read-only evidence for UI projection. Missing authority is not an
 * error, but it can never make a coordinated run visible.
 */
export async function readCodevalancheWorkspaceConversationCanonicalEvidence(input: {
  tenantId: string
  workspaceId: string
  conversationId: string
  env?: NodeJS.ProcessEnv
}): Promise<CodevalancheConversationCanonicalEvidence> {
  return (await readCodevalancheWorkspaceConversationCanonicalEvidenceVersioned(input)).evidence
}

/**
 * The same evidence, with a version naming exactly what it was derived from:
 * the journal's SHA-256 when there is one, otherwise the reason there is none.
 * The journal is re-verified only when its bytes change
 * (`readExistingServerConversationTurnLedgerSnapshotVersioned`).
 */
export async function readCodevalancheWorkspaceConversationCanonicalEvidenceVersioned(input: {
  tenantId: string
  workspaceId: string
  conversationId: string
  env?: NodeJS.ProcessEnv
}): Promise<{ evidence: CodevalancheConversationCanonicalEvidence; version: string }> {
  const rootDir = resolveCodevalancheConversationTurnContextOsRoot(input.env ?? getEnvironment())
  if (!rootDir) return { evidence: Object.freeze({ state: "missing" as const }), version: "missing:no-root" }
  try {
    const { snapshot, version } = await readExistingServerConversationTurnLedgerSnapshotVersioned({
      rootDir,
      identity: {
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
      },
    }, "async")
    if (!snapshot) return { evidence: Object.freeze({ state: "missing" as const }), version }
    if (snapshot.repairedTornTail) return { evidence: Object.freeze({ state: "unavailable" as const }), version }
    return { evidence: Object.freeze({ state: "available" as const, snapshot }), version }
  } catch {
    return { evidence: Object.freeze({ state: "unavailable" as const }), version: "unavailable" }
  }
}
