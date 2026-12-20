import fs from "node:fs/promises"

import {
  CodevalancheWorkspaceStabilizationHistorySchema,
  type CodevalancheWorkspaceStabilizationHistory,
  type CodevalancheWorkspaceStabilizationReport,
} from "./workspaceSchemas.ts"
import { isRetiredWorkspaceAgentToolName } from "./workspaceRetiredAgentToolHistory.ts"
import { writeJsonFileAtomic } from "./workspaceAtomicWrite.ts"
import {
  prepareContainedCodevalancheMetadataWritePath,
  resolveCodevalancheWorkspaceInternalMetadataPath,
} from "./workspaceInternalMetadataPath.ts"
import { isCodevalancheWorkspaceAgentReadablePath } from "./workspacePathPolicy.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"

const WORKSPACE_STABILIZATION_HISTORY_FILENAME = "stabilization-history.json"
const MAX_STABILIZATION_REPORTS = 30

export async function readWorkspaceStabilizationHistory(input: {
  workspaceId: string
  workspaceRoot: string
}): Promise<CodevalancheWorkspaceStabilizationHistory> {
  const historyPath = getWorkspaceStabilizationHistoryPath(input.workspaceRoot)

  try {
    const source = await fs.readFile(/*turbopackIgnore: true*/ historyPath, "utf8")
    const history = CodevalancheWorkspaceStabilizationHistorySchema.parse(
      normalizeLegacyStabilizationHistory(JSON.parse(source)),
    )
    return {
      ...history,
      reports: history.reports.map((report) => ({
        ...report,
        changedPaths: report.changedPaths.filter(isCodevalancheWorkspaceAgentReadablePath),
        steps: report.steps
          .map((step) => ({
            ...step,
            changedPaths: step.changedPaths.filter(isCodevalancheWorkspaceAgentReadablePath),
          }))
          .filter((step, index) =>
            report.steps[index]?.changedPaths.length === 0 || step.changedPaths.length > 0
          ),
        iterations: report.iterations
          .map((iteration) => ({
            ...iteration,
            changedPaths: iteration.changedPaths.filter(isCodevalancheWorkspaceAgentReadablePath),
          }))
          .filter((iteration, index) =>
            report.iterations[index]?.changedPaths.length === 0 || iteration.changedPaths.length > 0
          ),
      })),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        workspaceId: input.workspaceId,
        reports: [],
      }
    }
    throw error
  }
}

function normalizeLegacyStabilizationHistory(raw: unknown): unknown {
  if (!isRecord(raw) || !Array.isArray(raw.reports)) return raw

  return {
    ...raw,
    reports: raw.reports.map((report) => normalizeLegacyStabilizationReport(report)),
  }
}

function normalizeLegacyStabilizationReport(raw: unknown): unknown {
  if (!isRecord(raw)) return raw

  return {
    ...raw,
    steps: Array.isArray(raw.steps)
      ? raw.steps.filter((step) => !isRetiredStabilizationToolStep(step))
      : raw.steps,
    readinessBefore: normalizeLegacyReadinessSnapshot(raw.readinessBefore),
    readinessAfter: normalizeLegacyReadinessSnapshot(raw.readinessAfter),
  }
}

function normalizeLegacyReadinessSnapshot(raw: unknown): unknown {
  if (!isRecord(raw)) return raw

  return {
    ...raw,
    readyForDeveloperReview: typeof raw.readyForDeveloperReview === "boolean"
      ? raw.readyForDeveloperReview
      : false,
    readyForZipHandoff: typeof raw.readyForZipHandoff === "boolean"
      ? raw.readyForZipHandoff
      : false,
  }
}

function isRetiredStabilizationToolStep(raw: unknown) {
  return isRecord(raw) && isRetiredWorkspaceAgentToolName(raw.toolName)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function recordWorkspaceStabilizationReport(input: {
  workspaceId: string
  workspaceRoot: string
  report: CodevalancheWorkspaceStabilizationReport
}) {
  await withCodevalancheWorkspaceMutationLock(input.workspaceId, async () => {
    const history = await readWorkspaceStabilizationHistory({
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
    })
    const nextHistory: CodevalancheWorkspaceStabilizationHistory = {
      workspaceId: input.workspaceId,
      reports: [...history.reports, input.report].slice(-MAX_STABILIZATION_REPORTS),
    }

    // Re-check immediately before the write, not at the top of the function.
    const historyPath = await prepareContainedCodevalancheMetadataWritePath({
      workspaceRoot: input.workspaceRoot,
      relativeSegments: [WORKSPACE_STABILIZATION_HISTORY_FILENAME],
      refusalLabel: "Workspace stabilization history",
    })
    await writeJsonFileAtomic(historyPath, nextHistory)
  })

  return input.report
}

function getWorkspaceStabilizationHistoryPath(workspaceRoot: string) {
  return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, WORKSPACE_STABILIZATION_HISTORY_FILENAME)
}
