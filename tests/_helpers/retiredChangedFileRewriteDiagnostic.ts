// Historical rewrite diagnostic exercised only by tests, not a product entry point.
import { readWorkspaceAssistantHistory } from "../../lib/codevalanche/workspace/workspaceAssistantHistory.ts"
import { buildWorkspaceConformanceReport } from "../../lib/codevalanche/workspace/workspaceConformance.ts"
import { getCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"

export type RetiredChangedFileRewriteInput = {
  workspaceId: string
  targetPaths?: string[]
  modelId?: string
}

export type RetiredChangedFileRewriteSkippedPayload = {
  skipped: true
  targetPaths: string[]
  reason: "conformance_gate_authoritative"
}

export async function reportRetiredChangedFileRewriteUnavailable(
  input: RetiredChangedFileRewriteInput,
): Promise<never> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const history = await readWorkspaceAssistantHistory(workspace.id)
  const targetPaths = normalizeRetiredRewriteTargetPaths(input.targetPaths?.length
    ? input.targetPaths
    : history.turns.at(-1)?.changedPaths || [])

  if (targetPaths.length === 0) {
    throw new Error("No changed files are available for retired changed-file rewrite diagnostics.")
  }

  const conformanceReport = await buildWorkspaceConformanceReport(workspace.id)
  const exactIssues = conformanceReport.issues.filter((issue) =>
    targetPaths.includes(issue.sourceFile)
  )

  const issueSummary = exactIssues.length > 0
    ? exactIssues.map((issue) => `${issue.sourceFile}: ${issue.message}`).join(" | ")
    : "No current conformance issues were found for the requested targets."
  throw new Error([
    "Deterministic workspace assistant regex rewrites were removed.",
    "The conformance gate is the authority for generated write safety.",
    `Targets: ${targetPaths.join(", ")}.`,
    `Gate evidence: ${issueSummary}`,
  ].join(" "))
}

function normalizeRetiredRewriteTargetPaths(paths: string[]) {
  return [...new Set(paths.map((path) => path.trim()).filter(Boolean))]
}
