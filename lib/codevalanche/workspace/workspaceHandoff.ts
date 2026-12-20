import type { CodevalancheWorkspaceHandoffReport } from "./workspaceSchemas.ts"
import { readWorkspaceActivity } from "./workspaceActivity.ts"
import { readWorkspaceAssistantHistory } from "./workspaceAssistantHistory.ts"
import { buildWorkspaceConformanceReport } from "./workspaceConformance.ts"
import { readWorkspaceSnapshotIndex } from "./workspaceSnapshots.ts"
import { readWorkspaceStabilizationHistory } from "./workspaceStabilization.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"
import { createWorkspaceIndexService } from "./codeIntelligence/workspaceIndexService.ts"
import type { CodevalancheWorkspaceInventoryFile } from "./workspaceInventory.ts"
import type { WorkspaceReportComputationContext } from "./workspaceReportComputationContext.ts"

export async function buildWorkspaceHandoffReport(
  workspaceId: string,
  context?: WorkspaceReportComputationContext,
): Promise<CodevalancheWorkspaceHandoffReport> {
  const workspace = context ? await context.workspace() : await getCodevalancheWorkspace(workspaceId)
  const [inventory, conformanceReport, activity, assistantHistory, snapshotIndex, stabilizationHistory] = await Promise.all([
    context ? context.inventory() : collectWorkspaceInventoryFiles(workspace.rootDir),
    context ? context.conformanceReport() : buildWorkspaceConformanceReport(workspace.id),
    context ? context.activity() : readWorkspaceActivity({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }),
    context ? context.assistantHistory() : readWorkspaceAssistantHistory(workspace.id),
    context ? context.snapshotIndex() : readWorkspaceSnapshotIndex({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }),
    context ? context.stabilizationHistory() : readWorkspaceStabilizationHistory({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }),
  ])

  const routes = inventory
    .filter((file) => /(^|\/)app\/.+\/page\.tsx$|^app\/page\.tsx$/.test(file.path))
    .map((file) => ({
      path: toRoutePath(file.path),
      sourceFile: file.path,
    }))
    .sort((left, right) => left.path.localeCompare(right.path))

  const fileCountsByExtension: Record<string, number> = {}
  for (const file of inventory) {
    const extension = getFileExtension(file.path)
    fileCountsByExtension[extension] = (fileCountsByExtension[extension] || 0) + 1
  }
  const latestStabilization = stabilizationHistory.reports.at(-1) || null

  return {
    workspaceId: workspace.id,
    summary: {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      templateId: workspace.templateId,
      totalFileCount: inventory.length,
      routeCount: routes.length,
      snapshotCount: snapshotIndex.snapshots.length,
      activityCount: activity.entries.length,
      assistantTurnCount: assistantHistory.turns.length,
      stabilizationRunCount: stabilizationHistory.reports.length,
      latestStabilizationStatus: latestStabilization?.status ?? null,
      latestStabilizationCompletedAt: latestStabilization?.completedAt ?? null,
      gitInitialized: workspace.gitInitialized,
      latestCommitSha: workspace.latestCommitSha,
      fileCountsByExtension,
    },
    routes,
    qualitySummary: buildHandoffQualitySummary(conformanceReport),
    latestAssistantSummary: assistantHistory.turns.at(-1)?.summary ?? null,
    latestActivitySummary: activity.entries.at(-1)?.summary ?? null,
    exportedAt: new Date().toISOString(),
  }
}

function buildHandoffQualitySummary(
  conformanceReport: Awaited<ReturnType<typeof buildWorkspaceConformanceReport>>,
) {
  const fallbackFiles = new Set(
    conformanceReport.issues
      .filter((issue) => issue.category === "fallback")
      .map((issue) => issue.sourceFile),
  )
  const reasons: string[] = []

  if (fallbackFiles.size > 0) {
    reasons.push(`${fallbackFiles.size} fallback-generated file${fallbackFiles.size === 1 ? "" : "s"} remain in the handoff.`)
  }
  if (conformanceReport.summary.errorCount > 0) {
    reasons.push(`${conformanceReport.summary.errorCount} conformance error${conformanceReport.summary.errorCount === 1 ? "" : "s"} remain.`)
  }
  const status = conformanceReport.summary.errorCount > 0 || fallbackFiles.size > 0
    ? "blocked"
    : conformanceReport.summary.issueCount > 0
      ? "warn"
      : "pass"

  return {
    status,
    issueCount: conformanceReport.summary.issueCount,
    errorCount: conformanceReport.summary.errorCount,
    warningCount: conformanceReport.summary.warningCount,
    fallbackFileCount: fallbackFiles.size,
    reasons: reasons.length > 0
      ? reasons
      : [
        status === "pass"
          ? "No handoff-blocking conformance issues were detected."
          : "Only non-blocking conformance warnings were detected.",
      ],
  } satisfies CodevalancheWorkspaceHandoffReport["qualitySummary"]
}

function toRoutePath(sourceFile: string) {
  const segments = sourceFile.replace(/\\/g, "/").split("/")
  const routeSegments = segments
    .slice(1, -1)
    .filter((segment) => segment && !segment.startsWith("(") && !segment.startsWith("@"))

  return routeSegments.length === 0 ? "/" : `/${routeSegments.join("/")}`
}

function getFileExtension(filePath: string) {
  const match = filePath.match(/(\.[^./]+)$/)
  return match?.[1]?.toLowerCase() || "(none)"
}

async function collectWorkspaceInventoryFiles(workspaceRoot: string): Promise<CodevalancheWorkspaceInventoryFile[]> {
  const index = await createWorkspaceIndexService().indexWorkspace({ workspaceRoot })
  return index.files.map((file) => ({
    path: file.path,
    content: file.content,
    sizeBytes: file.sizeBytes,
    skipReason: file.skipReason,
  }))
}
