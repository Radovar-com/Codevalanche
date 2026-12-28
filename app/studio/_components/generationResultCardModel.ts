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
  // A run of an older version can lack this field: then nobody knows how many
  // files changed, and the line leaves the count out.
  const changedCount = run.changedPaths?.length ?? 0
  const tone = getGenerationResultTone(run)
  const claimVerdict = run.claimVerdict?.verdict
  const changeLabel = !run.changedPaths ? null : changedCount > 0
    ? studioT("studio.remaining.changedFiles.count", { count: changedCount })
    : studioT("studio.count.noFilesChanged")
  const sentences = (detail: string | null) => [changeLabel && `${changeLabel}.`, detail].filter(Boolean).join(" ")

  if (tone === "danger") {
    return {
      tone,
      line: sentences(studioT("studio.generation.needsAttention")),
      detail: studioT("studio.generation.needsAttention"),
    }
  }
  if (tone === "warning") {
    const detail = claimVerdict && claimVerdict !== "verified"
      ? formatVerificationLabel(claimVerdict)
      : studioT("studio.generation.reviewNeeded")
    return { tone, line: sentences(detail), detail }
  }

  const detail = changedCount > 0 && claimVerdict ? formatVerificationLabel(claimVerdict) : null
  return {
    tone,
    line: sentences(detail),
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
  // Without its checks an old run counts as not checked, as when its file was read by the older versions.
  const gateStatus = run.verification?.gateStatus ?? "warn"
  const previewStatus = run.verification?.preview?.status
  if (run.status === "failed" || gateStatus === "blocked") {
    return "danger"
  }
  if (run.claimVerdict?.verdict === "failed") return "danger"
  if (
    run.status === "completed_with_warnings"
    || gateStatus === "warn"
    || previewStatus === "warn"
    || previewStatus === "blocked"
    || run.claimVerdict?.verdict === "partial"
    || run.claimVerdict?.verdict === "unknown"
  ) {
    return "warning"
  }
  if (run.claimVerdict?.verdict === "verified") return "success"
  return "neutral"
}
