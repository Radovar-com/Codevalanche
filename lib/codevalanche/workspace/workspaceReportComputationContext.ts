import { readWorkspaceActivity } from "./workspaceActivity.ts"
import { readWorkspaceAgentLoopHistory } from "./workspaceAgentLoopHistory.ts"
import { readWorkspaceAgentToolHistory } from "./workspaceAgentToolHistory.ts"
import { readWorkspaceAssistantHistory } from "./workspaceAssistantHistory.ts"
import { readCodevalancheWorkspaceChecksReport } from "./workspaceChecks.ts"
import { buildWorkspaceConformanceReportFromInventory } from "./workspaceConformance.ts"
import { buildWorkspaceHandoffReport } from "./workspaceHandoff.ts"
import {
  collectWorkspaceInventoryFiles,
  type CodevalancheWorkspaceInventoryFile,
} from "./workspaceInventory.ts"
import type { CodevalancheWorkspaceManifest } from "./workspaceSchemas.ts"
import { readWorkspaceSnapshotIndex } from "./workspaceSnapshots.ts"
import { readWorkspaceStabilizationHistory } from "./workspaceStabilization.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"
import { buildWorkspaceTier1Report } from "./workspaceTier1.ts"

export type WorkspaceReportComputationContext = {
  workspaceId: string
  workspace(): Promise<CodevalancheWorkspaceManifest>
  inventory(): Promise<CodevalancheWorkspaceInventoryFile[]>
  conformanceReport(): Promise<ReturnType<typeof buildWorkspaceConformanceReportFromInventory>>
  handoffReport(): ReturnType<typeof buildWorkspaceHandoffReport>
  tier1Report(): ReturnType<typeof buildWorkspaceTier1Report>
  activity(): ReturnType<typeof readWorkspaceActivity>
  agentLoopHistory(): ReturnType<typeof readWorkspaceAgentLoopHistory>
  agentToolHistory(): ReturnType<typeof readWorkspaceAgentToolHistory>
  assistantHistory(): ReturnType<typeof readWorkspaceAssistantHistory>
  checksReport(): ReturnType<typeof readCodevalancheWorkspaceChecksReport>
  snapshotIndex(): ReturnType<typeof readWorkspaceSnapshotIndex>
  stabilizationHistory(): ReturnType<typeof readWorkspaceStabilizationHistory>
}

export function createWorkspaceReportComputationContext(input: {
  workspaceId: string
  workspace?: CodevalancheWorkspaceManifest
  collectInventory?: (workspaceRoot: string) => Promise<CodevalancheWorkspaceInventoryFile[]>
}): WorkspaceReportComputationContext {
  const cache = new Map<string, Promise<unknown>>()
  const memo = <T>(key: string, build: () => Promise<T>): Promise<T> => {
    const existing = cache.get(key)
    if (existing) return existing as Promise<T>
    const pending = build()
    cache.set(key, pending)
    return pending
  }
  const collectInventory = input.collectInventory ?? collectWorkspaceInventoryFiles
  const withWorkspace = <T>(build: (workspace: CodevalancheWorkspaceManifest) => Promise<T>) =>
    context.workspace().then(build)

  const context: WorkspaceReportComputationContext = {
    workspaceId: input.workspaceId,
    workspace: () => memo("workspace", async () => input.workspace ?? getCodevalancheWorkspace(input.workspaceId)),
    inventory: () => memo("inventory", () => withWorkspace((workspace) => collectInventory(workspace.rootDir))),
    conformanceReport: () => memo("conformance", async () => buildWorkspaceConformanceReportFromInventory({
      workspaceId: input.workspaceId,
      inventory: await context.inventory(),
    })),
    handoffReport: () => memo("handoff", () => buildWorkspaceHandoffReport(input.workspaceId, context)),
    tier1Report: () => memo("tier1", () => buildWorkspaceTier1Report(input.workspaceId, context)),
    activity: () => memo("activity", () => withWorkspace((workspace) => readWorkspaceActivity({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }))),
    agentLoopHistory: () => memo("agent_loop_history", () => withWorkspace((workspace) => readWorkspaceAgentLoopHistory({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }))),
    agentToolHistory: () => memo("agent_tool_history", () => withWorkspace((workspace) => readWorkspaceAgentToolHistory({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }))),
    assistantHistory: () => memo("assistant_history", () => withWorkspace((workspace) => readWorkspaceAssistantHistory(workspace.id))),
    checksReport: () => memo("checks", () => withWorkspace((workspace) => readCodevalancheWorkspaceChecksReport(workspace.id))),
    snapshotIndex: () => memo("snapshot_index", () => withWorkspace((workspace) => readWorkspaceSnapshotIndex({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }))),
    stabilizationHistory: () => memo("stabilization_history", () => withWorkspace((workspace) => readWorkspaceStabilizationHistory({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }))),
  }

  return context
}
