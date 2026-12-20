import type {
  CodevalancheWorkspaceDeliveryArtifact,
  CodevalancheWorkspaceReadinessStatus,
} from "./workspaceSchemas.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"

export const CODEVALANCHE_WORKSPACE_REQUIRED_HANDOFF_ARTIFACT_IDS = [
  "agent_tools",
  "agent_tool_history",
  "snapshots",
  "conversation",
] as const

export function buildDeliveryArtifactManifest(
  workspaceId: string,
  _patchAvailable: boolean,
): CodevalancheWorkspaceDeliveryArtifact[] {
  const artifacts: Array<Omit<CodevalancheWorkspaceDeliveryArtifact, "location">> = [
    {
      id: "agent_tools",
      label: "Agent tool manifest",
      filename: "codevalanche-workspace-agent-tools.json",
      apiPath: codevalancheRoutePath("/api/codevalanche/workspaces/:param/agent-tools/manifest", workspaceId),
      contentType: "application/json",
      required: true,
    },
    {
      id: "agent_tool_history",
      label: "Agent tool history",
      filename: "codevalanche-workspace-agent-tool-history.json",
      apiPath: codevalancheRoutePath("/api/codevalanche/workspaces/:param/agent-tools/history", workspaceId),
      contentType: "application/json",
      required: true,
    },
    {
      id: "snapshots",
      label: "Project versions",
      filename: "codevalanche-workspace-snapshots.json",
      apiPath: codevalancheRoutePath("/api/codevalanche/workspaces/:param/snapshots", workspaceId),
      contentType: "application/json",
      required: true,
    },
    {
      id: "conversation",
      label: "Conversation report",
      filename: "codevalanche-workspace-conversation.json",
      apiPath: codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversation", workspaceId),
      contentType: "application/json",
      required: true,
    },
  ]

  return artifacts.map((artifact) => ({
    ...artifact,
    location: "archive_member",
  }))
}

export function evaluateDeliveryArtifactIntegrity(
  artifacts: CodevalancheWorkspaceDeliveryArtifact[],
) {
  const requiredArtifacts = artifacts.filter((artifact) => artifact.required)
  const requiredIds = new Set(requiredArtifacts.map((artifact) => artifact.id))
  const requiredFilenames = requiredArtifacts.map((artifact) => artifact.filename)
  const duplicateIds = findDuplicates(requiredArtifacts.map((artifact) => artifact.id))
  const duplicateFilenames = findDuplicates(requiredFilenames)
  const missingRequiredIds = CODEVALANCHE_WORKSPACE_REQUIRED_HANDOFF_ARTIFACT_IDS
    .filter((id) => !requiredIds.has(id))
  const missingTier1Ids: string[] = []
  const machineReadableCount = requiredArtifacts.filter((artifact) =>
    artifact.contentType === "application/json" ||
    artifact.contentType === "application/schema+json"
  ).length
  const status: CodevalancheWorkspaceReadinessStatus =
    missingRequiredIds.length > 0 || duplicateIds.length > 0 || duplicateFilenames.length > 0
      ? "blocked"
      : "pass"

  return {
    status,
    requiredCount: requiredArtifacts.length,
    machineReadableCount,
    missingRequiredIds,
    missingTier1Ids,
    duplicateIds,
    duplicateFilenames,
  }
}

function findDuplicates(values: string[]) {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) {
      duplicates.add(value)
    }
    seen.add(value)
  }
  return [...duplicates].sort()
}
