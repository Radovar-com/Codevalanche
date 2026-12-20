import type {
  CodevalancheWorkspaceCheckResult,
  CodevalancheWorkspaceChecksReport,
} from "./workspaceSchemas.ts"
import {
  prepareContainedCodevalancheMetadataWritePath,
  resolveCodevalancheWorkspaceInternalMetadataPath,
} from "./workspaceInternalMetadataPath.ts"
import { isCodevalancheWorkspaceStackVerificationCheckId } from "./workspaceStackVerification.ts"

const CHECKS_FILENAME = "checks.json"

export type CodevalancheWorkspaceChecksReportExecutionMode = "local" | "e2b"

export function getCodevalancheWorkspaceChecksPath(workspaceRoot: string) {
  return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, CHECKS_FILENAME)
}

/**
 * Write-path counterpart of `getCodevalancheWorkspaceChecksPath`. Callers that are
 * about to WRITE the report must use this instead: the checks themselves run
 * between resolving the path and persisting the result, and running checks is
 * exactly the window in which a hostile project can plant a junction.
 */
export function prepareContainedCodevalancheWorkspaceChecksWritePath(workspaceRoot: string) {
  return prepareContainedCodevalancheMetadataWritePath({
    workspaceRoot,
    relativeSegments: [CHECKS_FILENAME],
    refusalLabel: "Workspace checks report",
  })
}

export function buildCodevalancheWorkspaceChecksReport(
  workspaceId: string,
  executionMode: CodevalancheWorkspaceChecksReportExecutionMode,
  checks: CodevalancheWorkspaceCheckResult[],
): CodevalancheWorkspaceChecksReport {
  const passCount = checks.filter((check) => check.status === "pass").length
  const failCount = checks.filter((check) => check.status === "fail").length
  const skippedCount = checks.filter((check) => check.status === "skipped").length
  const stackVerificationPassCount = checks.filter((check) =>
    check.status === "pass" && isCodevalancheWorkspaceStackVerificationCheckId(check.id)
  ).length

  return {
    workspaceId,
    executionMode,
    status: failCount > 0
      ? "fail"
      : skippedCount > 0 && stackVerificationPassCount === 0
        ? "skipped"
        : "pass",
    passCount,
    failCount,
    skippedCount,
    checks,
    generatedAt: new Date().toISOString(),
  }
}
