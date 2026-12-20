import { z } from "zod"

import { CodevalancheWorkspaceAgentCoordinationFileDiffSchema } from "./schemas/history.ts"
import { isCodevalancheWorkspaceClientReadablePath } from "./workspacePathPolicyShared.ts"

const CODEVALANCHE_WORKSPACE_COORDINATION_MAX_PATHS = 10
const CODEVALANCHE_WORKSPACE_COORDINATION_MAX_FILE_DIFFS = 5
const CODEVALANCHE_WORKSPACE_COORDINATION_MAX_PATH_LENGTH = 260
const CODEVALANCHE_WORKSPACE_COORDINATION_MAX_HUNKS = 3
const CODEVALANCHE_WORKSPACE_COORDINATION_MAX_HUNK_HEADER_LENGTH = 160
const CODEVALANCHE_WORKSPACE_COORDINATION_MAX_HUNK_LINES = 12
const CODEVALANCHE_WORKSPACE_COORDINATION_MAX_LINE_LENGTH = 240

const CodevalancheWorkspaceAgentCoordinationRecoveryActionSchema = z.enum([
  "refresh_context",
  "continue_on_latest",
  "run_rebased",
  "answer_in_draft",
  "stale_revision_advisory",
])

export const CodevalancheWorkspaceAgentCoordinationRecoveryChoiceSchema = z.object({
  action: CodevalancheWorkspaceAgentCoordinationRecoveryActionSchema,
  promptPreview: z.string().min(1).max(160).optional(),
  recommendationAction: z.enum([
    "continue_after_refresh",
    "rebase_after_refresh",
    "ask_user",
  ]).optional(),
  expectedRevision: z.string().min(1).max(128).optional(),
  currentRevision: z.string().min(1).max(128).optional(),
  selectedPath: z.string().min(1).max(260).nullable().optional(),
  changedPaths: z.array(z.string().min(1).max(260)).max(10).prefault([]),
  overlappingPaths: z.array(z.string().min(1).max(260)).max(10).prefault([]),
  changedFileDiffs: z.array(CodevalancheWorkspaceAgentCoordinationFileDiffSchema).max(5).optional(),
  summary: z.string().min(1).max(500).optional(),
  activityId: z.string().min(1).max(96).optional(),
})

export type CodevalancheWorkspaceAgentCoordinationRecoveryAction = z.infer<
  typeof CodevalancheWorkspaceAgentCoordinationRecoveryActionSchema
>

export type CodevalancheWorkspaceAgentCoordinationRecoveryChoice = z.infer<
  typeof CodevalancheWorkspaceAgentCoordinationRecoveryChoiceSchema
>

export function sanitizeCodevalancheWorkspaceCoordinationRecoveryChoice(
  recovery: CodevalancheWorkspaceAgentCoordinationRecoveryChoice,
): CodevalancheWorkspaceAgentCoordinationRecoveryChoice {
  const changedPaths = recovery.changedPaths
    .filter(isBoundedReadableCoordinationPath)
    .slice(0, CODEVALANCHE_WORKSPACE_COORDINATION_MAX_PATHS)
  const overlappingPaths = recovery.overlappingPaths
    .filter(isBoundedReadableCoordinationPath)
    .slice(0, CODEVALANCHE_WORKSPACE_COORDINATION_MAX_PATHS)
  const changedFileDiffs = recovery.changedFileDiffs
    ?.filter((fileDiff) => isBoundedReadableCoordinationPath(fileDiff.path))
    .slice(0, CODEVALANCHE_WORKSPACE_COORDINATION_MAX_FILE_DIFFS)
    .map((fileDiff) => ({
      path: fileDiff.path,
      hunks: fileDiff.hunks
        .slice(0, CODEVALANCHE_WORKSPACE_COORDINATION_MAX_HUNKS)
        .map((hunk) => ({
          header: hunk.header
            .trim()
            .slice(0, CODEVALANCHE_WORKSPACE_COORDINATION_MAX_HUNK_HEADER_LENGTH),
          lines: hunk.lines
            .slice(0, CODEVALANCHE_WORKSPACE_COORDINATION_MAX_HUNK_LINES)
            .map((line) => ({
              ...line,
              content: line.content.slice(0, CODEVALANCHE_WORKSPACE_COORDINATION_MAX_LINE_LENGTH),
            })),
        }))
        .filter((hunk) => hunk.header.length > 0),
    }))
  return {
    ...recovery,
    selectedPath: recovery.selectedPath && isCodevalancheWorkspaceClientReadablePath(recovery.selectedPath)
      ? recovery.selectedPath
      : null,
    changedPaths,
    overlappingPaths,
    ...(changedFileDiffs ? { changedFileDiffs } : {}),
  }
}

function isBoundedReadableCoordinationPath(path: string) {
  return path.length <= CODEVALANCHE_WORKSPACE_COORDINATION_MAX_PATH_LENGTH
    && isCodevalancheWorkspaceClientReadablePath(path)
}

export function resolveCodevalancheWorkspaceAgentCoordinationActivityPresentation(input: {
  source: string
  actor: string
  summary: string
}) {
  if (input.source !== "agent_coordination") return null

  const summaryDetails = parseCodevalancheWorkspaceCoordinationActivitySummary(input.summary)

  if (input.actor === "user") {
    const action = inferRecoveryActionFromSummary(input.summary)
    const actionLabel = action
      ? formatCodevalancheWorkspaceCoordinationRecoveryActionLabel(action)
      : "Recovery action"
    return {
      kind: "recovery_choice" as const,
      action,
      title: `Recovery: ${actionLabel}`,
      label: actionLabel,
      relevantPaths: summaryDetails.relevantPaths,
      primaryPath: summaryDetails.primaryPath,
      promptPreview: summaryDetails.promptPreview,
    }
  }

  return {
    kind: "coordination_advisory" as const,
    action: null,
    title: "Workspace revision advisory",
    label: "Revision advisory",
    relevantPaths: summaryDetails.relevantPaths,
    primaryPath: summaryDetails.primaryPath,
    promptPreview: summaryDetails.promptPreview,
  }
}

export function parseCodevalancheWorkspaceCoordinationActivitySummary(summary: string) {
  const relevantPaths = parseCoordinationRelevantPaths(summary)
  return {
    relevantPaths,
    primaryPath: relevantPaths[0] || null,
    promptPreview: parseCoordinationPromptPreview(summary),
  }
}

function formatCodevalancheWorkspaceCoordinationRecoveryActionLabel(
  action: CodevalancheWorkspaceAgentCoordinationRecoveryAction,
) {
  switch (action) {
    case "refresh_context":
      return "Context refreshed"
    case "continue_on_latest":
      return "Continue on latest"
    case "run_rebased":
      return "Retry paused draft"
    case "answer_in_draft":
      return "Answer in draft"
    case "stale_revision_advisory":
      return "Revision advisory"
  }
}

function getRecoveryActionSummary(action: CodevalancheWorkspaceAgentCoordinationRecoveryAction) {
  switch (action) {
    case "refresh_context":
      return "User refreshed context after a stale workspace pause."
    case "continue_on_latest":
      return "User chose to continue the paused draft on the latest project state."
    case "run_rebased":
      return "User chose to retry the paused draft on the latest project state."
    case "answer_in_draft":
      return "User chose to revise the paused draft before another write run."
    case "stale_revision_advisory":
      return "Workspace revision changed before execution; the agent continued with the latest context."
  }
}

function inferRecoveryActionFromSummary(summary: string): CodevalancheWorkspaceAgentCoordinationRecoveryAction | null {
  for (const action of CodevalancheWorkspaceAgentCoordinationRecoveryActionSchema.options) {
    if (summary.startsWith(getRecoveryActionSummary(action))) {
      return action
    }
  }
  if (summary.startsWith("User chose to run the paused draft rebased on the latest project state.")) {
    return "run_rebased"
  }
  return null
}

function parseCoordinationRelevantPaths(summary: string) {
  const marker = "Relevant paths:"
  const markerIndex = summary.indexOf(marker)
  if (markerIndex < 0) return []

  const startIndex = markerIndex + marker.length
  const draftIndex = summary.indexOf(" Draft:", startIndex)
  const rawValue = summary.slice(startIndex, draftIndex >= 0 ? draftIndex : summary.length).trim()
  const listValue = rawValue
    .replace(/\.$/, "")
    .replace(/\s+and\s+\d+\s+more$/i, "")
    .trim()

  if (!listValue) return []

  return listValue
    .split(",")
    .map((path) => path.trim())
    .filter((path) => path.length > 0 && isCodevalancheWorkspaceClientReadablePath(path))
}

function parseCoordinationPromptPreview(summary: string) {
  const marker = " Draft:"
  const markerIndex = summary.indexOf(marker)
  if (markerIndex < 0) return null

  const rawValue = summary.slice(markerIndex + marker.length).trim()
  const promptPreview = rawValue.replace(/\.$/, "").trim()
  return promptPreview || null
}

