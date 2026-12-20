import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceAgentCoordinationDecision } from "@/lib/codevalanche/workspace/workspaceRevision.ts"

export type CodevalancheStudioStaleWorkspaceCoordination = Extract<
  CodevalancheWorkspaceAgentCoordinationDecision,
  { status: "stale_workspace" }
>

export type CodevalancheStudioWorkspaceRevisionNotice = {
  detectedAt: string
  previousRevision: string
  currentRevision: string
  coordination: CodevalancheStudioStaleWorkspaceCoordination | null
}

export type CodevalancheStudioCoordinationFileDiff =
  CodevalancheStudioStaleWorkspaceCoordination["changedFileDiffs"][number]

export function buildWorkspaceRevisionNoticePresentation(
  notice: CodevalancheStudioWorkspaceRevisionNotice,
) {
  const coordination = notice.coordination
  const relevantPaths = coordination ? getCoordinationRelevantPaths(coordination) : []
  const diffPreviews = coordination
    ? selectCoordinationDiffPreviews(coordination, relevantPaths)
    : []

  return {
    summary: coordination?.recommendation.summary ||
      studioT("studio.coordination.refreshContext"),
    recommendationLabel: coordination
      ? getCoordinationActionLabel(coordination.recommendation.action)
      : null,
    relevantPaths,
    diffPreviews,
  }
}

export function getCoordinationRelevantPaths(
  coordination: CodevalancheStudioStaleWorkspaceCoordination,
) {
  return coordination.overlappingPaths.length > 0
    ? coordination.overlappingPaths
    : coordination.changedPaths
}

export function selectCoordinationDiffPreviews(
  coordination: CodevalancheStudioStaleWorkspaceCoordination,
  relevantPaths: string[],
) {
  if (coordination.changedFileDiffs.length === 0) return []
  if (relevantPaths.length === 0) return coordination.changedFileDiffs

  return coordination.changedFileDiffs.filter((fileDiff) =>
    relevantPaths.some((path) => studioWorkspacePathsOverlap(fileDiff.path, path))
  )
}

export function getCoordinationActionLabel(
  action: CodevalancheStudioStaleWorkspaceCoordination["recommendation"]["action"],
) {
  switch (action) {
    case "continue_after_refresh":
      return studioT("studio.revisionNotice.continueLatest")
    case "rebase_after_refresh":
      return studioT("studio.revisionNotice.retryPausedDraft")
    case "ask_user":
      return studioT("studio.revisionNotice.answerInDraft")
  }
}

function studioWorkspacePathsOverlap(left: string, right: string) {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}
