import type {
  CodevalancheAgentStudioExternalDiffDecision,
  CodevalancheAgentStudioExternalDiffPreview,
} from "./codevalancheAgentStudioProjection.ts"

export type CodevalancheAgentStudioChangeSetSummary = {
  applyStatus: "proposed" | "applied" | "failed" | "rejected" | "cancelled" | "blocked"
  approvalKind: "explicit" | "missing"
  approvalLabel: string
  changedPathCount: number
  evidenceRefs: string[]
}

export function buildCodevalancheAgentStudioChangeSetSummary(
  externalDiff: CodevalancheAgentStudioExternalDiffPreview | null,
  decision: CodevalancheAgentStudioExternalDiffDecision | null,
): CodevalancheAgentStudioChangeSetSummary | null {
  if (!externalDiff && !decision) return null
  const diffSha256 = decision?.diffSha256 || null
  const approvalId = decision?.approvalId || externalDiff?.approvalId || null
  const changedPaths = decision?.changedPaths || externalDiff?.changedPaths || []
  const applyStatus = decision?.result || "proposed"
  const approvalKind = approvalId && diffSha256 ? "explicit" : "missing"
  return {
    applyStatus,
    approvalKind,
    approvalLabel: approvalKind === "explicit"
      ? `explicit:${approvalId}`
      : "missing:server approval and diff sha not both present",
    changedPathCount: changedPaths.length,
    evidenceRefs: [
      approvalId ? `approval:${approvalId}` : "approval:missing",
      diffSha256 ? `sha256:${diffSha256}` : "sha256:missing",
      decision?.artifactId || externalDiff?.artifactId ? `artifact:${decision?.artifactId || externalDiff?.artifactId}` : "artifact:missing",
    ],
  }
}
