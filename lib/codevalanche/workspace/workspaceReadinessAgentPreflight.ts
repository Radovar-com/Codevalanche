import type {
  CodevalancheWorkspaceActivityEntry,
  CodevalancheWorkspaceAgentLoopPreflight,
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceReadinessStatus,
} from "./workspaceSchemas.ts"

type AgentPreflightEvidence = {
  source: "current_run" | "latest_run" | "missing"
  preflight: CodevalancheWorkspaceAgentLoopPreflight | null
  supersededByHumanReview: boolean
  runId?: string
  supersededBy?: string
}

export function buildAgentPreflightEvidence(input: {
  currentAgentPreflight?: {
    runId?: string
    preflight: CodevalancheWorkspaceAgentLoopPreflight
  }
  latestAgentRun: CodevalancheWorkspaceAgentLoopRun | null
  supersededByHumanReview: boolean
  latestHumanReviewActivity: CodevalancheWorkspaceActivityEntry | null
}): AgentPreflightEvidence {
  if (input.currentAgentPreflight) {
    return {
      source: "current_run",
      runId: input.currentAgentPreflight.runId,
      preflight: input.currentAgentPreflight.preflight,
      supersededByHumanReview: false,
    }
  }
  if (input.latestAgentRun) {
    return {
      source: "latest_run",
      runId: input.latestAgentRun.id,
      preflight: input.latestAgentRun.plan.preflight,
      supersededByHumanReview: input.supersededByHumanReview,
      supersededBy: input.supersededByHumanReview && input.latestHumanReviewActivity
        ? `${input.latestHumanReviewActivity.source}:${input.latestHumanReviewActivity.id}`
        : undefined,
    }
  }
  return {
    source: "missing",
    preflight: null,
    supersededByHumanReview: false,
  }
}

export function summarizeAgentPreflightEvidence(evidence: AgentPreflightEvidence) {
  if (evidence.source === "current_run") {
    return "Current agent loop passed through a bounded write preflight before readiness was evaluated."
  }
  if (evidence.supersededByHumanReview) {
    return "Latest blocked agent preflight was superseded by a later human file review."
  }
  if (evidence.source === "latest_run") {
    return "Latest agent loop declared and passed through a bounded write preflight before touching files."
  }
  return "No agent loop preflight has been recorded yet."
}

export function formatAgentPreflightEvidence(evidence: AgentPreflightEvidence) {
  if (!evidence.preflight) {
    return [
      "source=missing",
      "status=missing",
      "Run the Studio agent before developer handoff.",
    ]
  }
  return [
    `source=${evidence.source}`,
    evidence.runId ? `runId=${evidence.runId}` : null,
    `status=${evidence.preflight.status}`,
    `${evidence.preflight.acceptedWriteCount} accepted writes`,
    `${evidence.preflight.rejectedWriteCount} rejected writes`,
    `${evidence.preflight.highRiskWriteCount} high-risk writes`,
    evidence.supersededBy ? `supersededBy=${evidence.supersededBy}` : null,
  ].filter((item): item is string => typeof item === "string")
}

export function mapAgentPreflightStatus(
  evidence: AgentPreflightEvidence,
): CodevalancheWorkspaceReadinessStatus {
  if (!evidence.preflight) {
    return "warn"
  }
  if (evidence.supersededByHumanReview) {
    return "warn"
  }
  if (evidence.preflight.status === "blocked") {
    return "blocked"
  }
  if (
    evidence.preflight.status === "warn" ||
    evidence.preflight.rejectedWriteCount > 0 ||
    evidence.preflight.highRiskWriteCount > 0
  ) {
    return "warn"
  }
  return "pass"
}
