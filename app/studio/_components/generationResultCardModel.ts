import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceAgentLoopRun } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"

export type GenerationResultTone = "success" | "warning" | "danger" | "neutral"

export type AgentRunVerdictModel = {
  line: string
  /**
   * The verdict without the file count. The changed-files card under the
   * answer already says "8 files changed", so beside that card the line
   * says only this (16 Nov 2026: the count was shown twice); null when the
   * count was all the line had to say.
   */
  detail: string | null
  tone: GenerationResultTone
}

export function buildAgentRunVerdict(run: CodevalancheWorkspaceAgentLoopRun): AgentRunVerdictModel {
  const changedCount = run.changedPaths.length
  const tone = getGenerationResultTone(run)
  const claimVerdict = run.claimVerdict?.verdict
  const changeLabel = changedCount > 0
    ? studioT("studio.remaining.changedFiles.count", { count: changedCount })
    : studioT("studio.count.noFilesChanged")

  if (tone === "danger") {
    return {
      tone,
      line: `${changeLabel}. ${studioT("studio.generation.needsAttention")}`,
      detail: studioT("studio.generation.needsAttention"),
    }
  }
  if (tone === "warning") {
    const detail = claimVerdict && claimVerdict !== "verified"
      ? formatVerificationLabel(claimVerdict)
      : studioT("studio.generation.reviewNeeded")
    return { tone, line: `${changeLabel}. ${detail}`, detail }
  }

  const detail = changedCount > 0 && claimVerdict ? formatVerificationLabel(claimVerdict) : null
  return {
    tone,
    line: detail ? `${changeLabel}. ${detail}` : `${changeLabel}.`,
    detail,
  }
}

function formatVerificationLabel(verdict: CodevalancheWorkspaceAgentLoopRun["claimVerdict"]["verdict"] | undefined) {
  if (verdict === "verified") return studioT("studio.generation.verified")
  if (verdict === "failed") return studioT("studio.generation.verificationFailed")
  if (verdict === "partial") return studioT("studio.generation.partiallyVerified")
  if (verdict === "unknown" || verdict === "unverified") return studioT("studio.generation.notVerified")
  return null
}

function getGenerationResultTone(run: CodevalancheWorkspaceAgentLoopRun): GenerationResultTone {
  if (run.status === "failed" || run.verification.gateStatus === "blocked") {
    return "danger"
  }
  if (run.claimVerdict?.verdict === "failed") return "danger"
  if (
    run.status === "completed_with_warnings"
    || run.verification.gateStatus === "warn"
    || run.verification.preview.status === "warn"
    || run.verification.preview.status === "blocked"
    || run.claimVerdict?.verdict === "partial"
    || run.claimVerdict?.verdict === "unknown"
  ) {
    return "warning"
  }
  if (run.claimVerdict?.verdict === "verified") return "success"
  return "neutral"
}
