import type { z } from "zod"
import type { CodevalancheWorkspaceAgentLoopResponseContract } from "./agent-loop-evaluation.ts"
import type { CodevalancheWorkspaceAgentToolNameSchema } from "./shared.ts"

// Agent request mode, preflight, intent, and plan, as a saved run keeps them.
export type CodevalancheWorkspaceAgentRequestMode = "write" | "evaluate" | "plan" | "chat"

export type CodevalancheWorkspaceAgentRequestModeResolution = {
  requestedMode: CodevalancheWorkspaceAgentRequestMode
  effectiveMode: CodevalancheWorkspaceAgentRequestMode
  detectorSignal: "strong" | "weak" | "none"
  detectorReason: string | null
  matchedText: string | null
  overridden: boolean
}

export type CodevalancheWorkspaceAgentLoopStep = {
  invocationId: string
  toolName: z.infer<typeof CodevalancheWorkspaceAgentToolNameSchema>
  status: "success" | "error"
  summary: string
  changedPaths: string[]
  durationMs: number
  authorityGrant?: unknown
  previewEvidence?: {
    launchId: string
    evidenceSequence: number
    capturedAt: string
    allowedOrigin: string
    consoleErrorCount: number
    networkFailureCount: number
  }
}

export type CodevalancheWorkspaceAgentLoopPreflight = {
  status: "pass" | "warn" | "blocked"
  acceptedWriteCount: number
  rejectedWriteCount: number
  createCount: number
  updateCount: number
  highRiskWriteCount: number
  totalLineDelta: number
  guardrailSummary: {
    readBeforeWriteWarningCount: number
    intakeAlignmentWarningCount: number
    parallelSpecRejectionCount: number
    agentProtectedRejectionCount: number
  }
  files: {
    path: string
    operation: "create" | "update"
    previousLineCount: number
    nextLineCount: number
    lineDelta: number
    riskLevel: "low" | "medium" | "high"
    reasons: string[]
    guardrailTags: string[]
  }[]
  rejectedFiles: { path: string; reason: string }[]
  warnings: string[]
}

export type CodevalancheWorkspaceAgentLoopPlan = {
  objective: string
  planSteps: string[]
  readPaths: string[]
  writePaths: string[]
  mode: CodevalancheWorkspaceAgentRequestMode
  intent: {
    mode: "create_flow" | "modify_existing" | "quality_follow_up" | "handoff_artifacts" | "workspace_answer"
    keywords: string[]
    searchQueries: string[]
    candidateReadPaths: string[]
    suggestedWritePaths: string[]
    rationale: string
  }
  intakeAlignment: {
    briefSuppliedByUser: boolean
    intakeDocumentPath: string
    templateDirection: string
    routeTargets: string[]
    contractTargets: string[]
    acceptanceCriteria: string[]
    guardrails: string[]
  }
  changeScope?: {
    source: "intent_profile" | "selected_path" | "explicit_path" | "implementation_brief" | "intake" | "workspace_default"
    targetPaths: string[]
    allowedWritePaths: string[]
    readBeforeWritePaths: string[]
    blockedWritePaths: string[]
    routeTargets: string[]
    /** Legacy persisted field: advisory plan-size telemetry only, never write authority. */
    maxFiles: number
    riskLevel: "low" | "medium" | "high"
    confidence: number
    reasons: string[]
  }
  riskLevel: "low" | "medium" | "high"
  generatedBy: "model" | "fallback" | "deterministic"
  rationale: string
  responseContract?: CodevalancheWorkspaceAgentLoopResponseContract
  preflight: CodevalancheWorkspaceAgentLoopPreflight
}
