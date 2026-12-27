import { z } from "zod"

import { CodevalancheWorkspaceAgentCoordinationFileDiffSchema } from "./schemas/history.ts"
import { isCodevalancheWorkspaceClientReadablePath } from "./workspacePathPolicyShared.ts"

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

export function parseCodevalancheWorkspaceCoordinationActivitySummary(summary: string) {
  const relevantPaths = parseCoordinationRelevantPaths(summary)
  return {
    relevantPaths,
    primaryPath: relevantPaths[0] || null,
    promptPreview: parseCoordinationPromptPreview(summary),
  }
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
