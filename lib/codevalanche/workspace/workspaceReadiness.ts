import type {
  CodevalancheWorkspacePreviewStatus,
  CodevalancheWorkspaceActivityEntry,
  CodevalancheWorkspaceAgentLoopPreflight,
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceReadinessCriterion,
  CodevalancheWorkspaceReadinessReport,
  CodevalancheWorkspaceReadinessStatus,
} from "./workspaceSchemas.ts"
import { buildSourceDecisionDiagnosticsEntries } from "./clarification/SourceDecisionDiagnostics.ts"
import { listCodevalancheWorkspaceAgentTools } from "./workspaceAgentToolDefinitions.ts"
import {
  buildDeliveryArtifactManifest,
  evaluateDeliveryArtifactIntegrity,
} from "./workspaceDeliveryArtifacts.ts"
import { buildWorkspaceDeveloperHandoffPackage } from "./workspaceDeveloperHandoffPackage.ts"
import {
  createWorkspaceReportComputationContext,
  type WorkspaceReportComputationContext,
} from "./workspaceReportComputationContext.ts"
import type { readWorkspaceStabilizationHistory } from "./workspaceStabilization.ts"
import { summarizeSourceDecisionDiagnosticsEntries } from "./sourceDecisionDiagnosticsSummary.ts"
import { getLatestWorkspaceDurabilityStatus } from "./workspaceMutationJournal.ts"
import {
  buildAgentPreflightEvidence,
  formatAgentPreflightEvidence,
  mapAgentPreflightStatus,
  summarizeAgentPreflightEvidence,
} from "./workspaceReadinessAgentPreflight.ts"

export async function buildWorkspaceReadinessReport(
  workspaceId: string,
  options: {
    currentAgentPreflight?: {
      runId?: string
      preflight: CodevalancheWorkspaceAgentLoopPreflight
    }
    reportContext?: WorkspaceReportComputationContext
  } = {},
): Promise<CodevalancheWorkspaceReadinessReport> {
  const context = options.reportContext ?? createWorkspaceReportComputationContext({ workspaceId })
  const workspace = await context.workspace()
  const durabilityStatus = await getLatestWorkspaceDurabilityStatus(workspace.rootDir)
  const [handoffReport, conformanceReport, tier1Report, handoffPackage, previewSession, checksReport, toolHistory, agentLoopHistory, stabilizationHistory, activity] = await Promise.all([
    context.handoffReport(),
    context.conformanceReport(),
    context.tier1Report(),
    buildWorkspaceDeveloperHandoffPackage(workspace.id, {
      currentAgentPreflight: options.currentAgentPreflight,
      reportContext: context,
    }),
    // The preview session lives in the desktop shell; this report only ever sees it idle.
    Promise.resolve({ status: "idle" as CodevalancheWorkspacePreviewStatus, url: null as string | null }),
    context.checksReport(),
    context.agentToolHistory(),
    context.agentLoopHistory(),
    context.stabilizationHistory(),
    context.activity(),
  ])
  const agentTools = listCodevalancheWorkspaceAgentTools()
  const latestAgentRun = agentLoopHistory.runs.at(-1) || null
  const sourceDecisionSummary = summarizeSourceDecisionDiagnosticsEntries(
    buildSourceDecisionDiagnosticsEntries(agentLoopHistory.runs.slice().reverse()),
  )
  const latestHumanReviewActivity = findLatestHumanReviewActivity(activity.entries)
  const agentPreflightSuperseded = isAgentRunSupersededByHumanReview(latestAgentRun, latestHumanReviewActivity)
  const agentPreflightEvidence = buildAgentPreflightEvidence({
    currentAgentPreflight: options.currentAgentPreflight,
    latestAgentRun,
    supersededByHumanReview: agentPreflightSuperseded,
    latestHumanReviewActivity,
  })
  const latestStabilization = stabilizationHistory.reports.at(-1) || null
  const artifactIntegrity = evaluateDeliveryArtifactIntegrity(
    buildDeliveryArtifactManifest(workspace.id, handoffPackage.patch.trim().length > 0),
  )
  const generalCodeProject = workspace.templateId === "general_code_project"
  const generalImplementationFileCount = countGeneralImplementationFiles(handoffReport.summary.fileCountsByExtension)

  const criteria: CodevalancheWorkspaceReadinessCriterion[] = [
    {
      id: "tier2_workspace",
      label: "Tier 2 workspace",
      status: generalCodeProject
        ? generalImplementationFileCount > 0 ? "pass" : "blocked"
        : handoffReport.summary.totalFileCount > 0 && handoffReport.summary.routeCount > 0 ? "pass" : "blocked",
      summary: generalCodeProject
        ? generalImplementationFileCount > 0
          ? "Implementation source files are present for the selected stack."
          : "The general code workspace does not yet contain implementation source files."
        : handoffReport.summary.routeCount > 0
          ? "Real source files and routes are present."
          : "The workspace does not yet expose a runnable route surface.",
      evidence: generalCodeProject
        ? [
          `${handoffReport.summary.totalFileCount} files`,
          `${generalImplementationFileCount} implementation source files`,
          `${handoffReport.summary.routeCount} routes (not required)`,
        ]
        : [
          `${handoffReport.summary.totalFileCount} files`,
          `${handoffReport.summary.routeCount} routes`,
        ],
    },

    {
      id: "tier1_extraction",
      label: "Tier 1 extraction",
      status: "pass",
      summary: "Optional structural metadata was extracted from the current source without constraining its stack or UI.",
      evidence: [
        "optional=general_code_project",
        `${tier1Report.summary.componentCount} source components or modules`,
        `${tier1Report.summary.dataContractCount} data contracts`,
        `${tier1Report.summary.routeCount} detected routes`,
        `${tier1Report.summary.warnings.length} extraction warnings`,
      ],
    },
    {
      id: "conformance",
      label: "Conformance",
      status: generalCodeProject
        ? mapGeneralCodeConformanceToReadiness(conformanceReport.issues)
        : mapConformanceToReadiness({
          handoffStatus: handoffReport.qualitySummary.status,
          gateStatus: conformanceReport.gate.status,
        }),
      summary: "Current workspace code was checked for blocking code and safety problems.",
      evidence: [
        `gate=${conformanceReport.gate.status}`,
        `${conformanceReport.summary.issueCount} issues`,
        `${conformanceReport.summary.errorCount} errors`,
        `${handoffReport.qualitySummary.fallbackFileCount} fallback files`,
      ],
    },
    {
      id: "preview",
      label: "Preview runtime",
      status: generalCodeProject ? "pass" : mapPreviewStatus(previewSession.status),
      summary: generalCodeProject
        ? "Preview runtime is not required for this general code workspace."
        : previewSession.status === "running"
          ? "Preview is currently reachable from generated code."
          : "Preview is not currently running; start it before live review.",
      evidence: generalCodeProject
        ? [
          "not_applicable=general_code_project",
          `status=${previewSession.status}`,
          previewSession.url ? `url=${previewSession.url}` : "url=not available",
        ]
        : [
          `status=${previewSession.status}`,
          previewSession.url ? `url=${previewSession.url}` : "url=not available",
        ],
    },
    {
      id: "workspace_checks",
      label: "Workspace checks",
      status: mapChecksStatus(checksReport.status),
      summary: checksReport.status === "not_run"
        ? "Build checks have not been run for this workspace yet."
        : "Build-oriented workspace checks have a persisted result.",
      evidence: [
        `status=${checksReport.status}`,
        `${checksReport.passCount} passed`,
        `${checksReport.failCount} failed`,
        `${checksReport.skippedCount} skipped`,
      ],
    },
    {
      id: "workspace_durability",
      label: "Workspace durability",
      status: durabilityStatus.interruptedMutation || durabilityStatus.staleTempFilesRemoved > 0 ? "warn" : "pass",
      summary: durabilityStatus.interruptedMutation
        ? "An interrupted workspace mutation was detected; use snapshots or undo history as the recovery route."
        : durabilityStatus.staleTempFilesRemoved > 0
          ? "Stale atomic-write temp files were removed during workspace open."
          : "No interrupted mutation or stale atomic-write debris was detected on workspace open.",
      evidence: [
        `journal=${durabilityStatus.journal.status}`,
        `interruptedMutation=${durabilityStatus.interruptedMutation ? "yes" : "no"}`,
        `staleTempFilesRemoved=${durabilityStatus.staleTempFilesRemoved}`,
        durabilityStatus.journal.status === "present"
          ? `runId=${durabilityStatus.journal.journal.runId}; files=${durabilityStatus.journal.journal.files.length}`
          : null,
        durabilityStatus.journal.status === "corrupt"
          ? `journalError=${durabilityStatus.journal.error}`
          : null,
      ].filter((item): item is string => typeof item === "string"),
    },
    {
      id: "agent_runtime",
      label: "Agent runtime tool surface",
      status: hasRequiredAgentTools(agentTools) ? "pass" : "blocked",
      summary: hasRequiredAgentTools(agentTools)
        ? "Bounded file, code search, preview, and check tools are available for the agent runtime."
        : "The agent runtime tool surface is incomplete.",
      evidence: [
        `${agentTools.length} registered tools`,
        `${agentTools.filter((tool) => tool.writeAccess).length} write-capable tools`,
        `${toolHistory.entries.length} audited invocations`,
      ],
    },
    {
      id: "agent_preflight",
      label: "Agent write preflight",
      status: mapAgentPreflightStatus(agentPreflightEvidence),
      summary: summarizeAgentPreflightEvidence(agentPreflightEvidence),
      evidence: formatAgentPreflightEvidence(agentPreflightEvidence),
    },
    {
      id: "source_decisions",
      label: "Source authority decisions",
      status: sourceDecisionSummary.currentUnresolvedDecisionCount > 0 ? "blocked" : "pass",
      summary: sourceDecisionSummary.currentUnresolvedDecisionCount > 0
        ? "Blocking source authority decisions remain unresolved."
        : "No blocking source authority decisions are unresolved.",
      evidence: [
        `${sourceDecisionSummary.sourceIntakeRunCount}/${sourceDecisionSummary.runCount} source-intake run(s); latestSourceIntakeRunId=${sourceDecisionSummary.latestSourceIntakeRunId || "none"}`,
        `${sourceDecisionSummary.currentUnresolvedDecisionCount} unresolved blocking source decision(s)`,
        `${sourceDecisionSummary.historicalUnresolvedDecisionCount} historical unresolved blocking source decision occurrence(s)`,
        `${sourceDecisionSummary.selectedAuthorityOverrideCount} selected authority override(s)`,
        `${sourceDecisionSummary.delegatedSourceQuestionCount} delegated source question(s)`,
        `${sourceDecisionSummary.skippedSourceQuestionCount} skipped source question(s); ${sourceDecisionSummary.currentUnresolvedDecisionCount > 0 ? "resolution=answer_source_authority_clarification_in_studio_then_rerun_readiness" : "resolution=none_required"}`,
      ],
    },
    {
      id: "stabilization",
      label: "Stabilization evidence",
      status: mapStabilizationStatus(latestStabilization),
      summary: latestStabilization
        ? "A deterministic stabilization pass has been recorded for the workspace."
        : "No stabilization run has been recorded for this workspace yet.",
      evidence: latestStabilization
        ? [
          `status=${latestStabilization.status}`,
          `${latestStabilization.iterationsRun} iterations`,
          `${latestStabilization.steps.length} tool steps`,
          `${latestStabilization.changedPaths.length} changed files`,
        ]
        : [
          "status=missing",
          "Run Stabilize project before delivery review.",
        ],
    },
    {
      id: "developer_handoff_package",
      label: "Developer handoff package",
      status: handoffPackage.report.readinessGate.status === "blocked"
        ? "blocked"
        : handoffPackage.report.patchAvailable ? "pass" : "warn",
      summary: handoffPackage.report.patchAvailable
        ? "A ZIP handoff patch is available for developer review."
        : "Developer handoff metadata exists, but no git patch is available yet.",
      evidence: [
        `git=${handoffPackage.report.gitInitialized ? "active" : "off"}`,
        `patch=${handoffPackage.report.patchAvailable ? "available" : "missing"}`,
        `gate=${handoffPackage.report.readinessGate.status}`,
      ],
    },
    {
      id: "handoff_bundle",
      label: "Handoff bundle",
      status: artifactIntegrity.status,
      summary: artifactIntegrity.status === "pass"
        ? "Required ZIP, review, readiness, and machine-readable Tier 1 artifacts are present in the handoff manifest."
        : "The handoff artifact manifest is missing required developer-delivery artifacts.",
      evidence: [
        `${artifactIntegrity.requiredCount} required artifacts`,
        `${artifactIntegrity.machineReadableCount} machine-readable artifacts`,
        `missingRequiredIds=${artifactIntegrity.missingRequiredIds.join(",") || "none"}`,
        `missingTier1Ids=${artifactIntegrity.missingTier1Ids.join(",") || "none"}`,
        `duplicateIds=${artifactIntegrity.duplicateIds.join(",") || "none"}`,
        `duplicateFilenames=${artifactIntegrity.duplicateFilenames.join(",") || "none"}`,
      ],
    },
  ]

  const blockingCount = criteria.filter((criterion) => criterion.status === "blocked").length
  const warningCount = criteria.filter((criterion) => criterion.status === "warn").length
  const overallStatus: CodevalancheWorkspaceReadinessStatus =
    blockingCount > 0 ? "blocked" : warningCount > 0 ? "warn" : "pass"

  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    overallStatus,
    readyForDeveloperReview: blockingCount === 0,
    readyForZipHandoff: overallStatus === "pass" && handoffPackage.report.patchAvailable,
    blockingCount,
    warningCount,
    criteria,
    generatedAt: new Date().toISOString(),
  }
}

function hasRequiredAgentTools(
  tools: ReturnType<typeof listCodevalancheWorkspaceAgentTools>,
) {
  const names = new Set(tools.map((tool) => tool.name))
  const requiredTools = [
    "list_files",
    "read_file",
    "write_file",
    "edit_file",
    "run_checks",
    "get_preview",
    "search_codebase",
  ] as const

  return requiredTools.every((name) => names.has(name))
}

function mapConformanceToReadiness(input: {
  handoffStatus: CodevalancheWorkspaceReadinessStatus
  gateStatus: CodevalancheWorkspaceReadinessStatus
}): CodevalancheWorkspaceReadinessStatus {
  if (input.handoffStatus === "blocked" || input.gateStatus === "blocked") {
    return "blocked"
  }
  if (input.handoffStatus === "warn" || input.gateStatus === "warn") {
    return "warn"
  }
  return "pass"
}

function mapGeneralCodeConformanceToReadiness(
  issues: Array<{ category: string; severity: string }>,
): CodevalancheWorkspaceReadinessStatus {
  if (issues.some((issue) => issue.severity === "error")) {
    return "blocked"
  }
  if (issues.length > 0) {
    return "warn"
  }
  return "pass"
}

function mapPreviewStatus(status: CodevalancheWorkspacePreviewStatus): CodevalancheWorkspaceReadinessStatus {
  if (status === "running") {
    return "pass"
  }
  if (status === "failed") {
    return "blocked"
  }
  return "warn"
}

function countGeneralImplementationFiles(fileCountsByExtension: Record<string, number>) {
  const implementationExtensions = new Set([
    ".c",
    ".cc",
    ".cpp",
    ".cs",
    ".css",
    ".go",
    ".h",
    ".hpp",
    ".html",
    ".java",
    ".js",
    ".jsx",
    ".kt",
    ".m",
    ".mm",
    ".php",
    ".ps1",
    ".py",
    ".rb",
    ".rs",
    ".sh",
    ".sql",
    ".swift",
    ".ts",
    ".tsx",
    ".vue",
  ])
  return Object.entries(fileCountsByExtension)
    .filter(([extension]) => implementationExtensions.has(extension))
    .reduce((sum, [, count]) => sum + count, 0)
}

function mapChecksStatus(status: "pass" | "fail" | "skipped" | "not_run"): CodevalancheWorkspaceReadinessStatus {
  if (status === "pass") {
    return "pass"
  }
  if (status === "fail") {
    return "blocked"
  }
  return "warn"
}

function findLatestHumanReviewActivity(entries: CodevalancheWorkspaceActivityEntry[]) {
  return entries
    .filter((entry) =>
      entry.actor === "user" &&
      entry.fileChanges.length > 0 &&
      ["file_save", "file_operation", "snapshot_restore"].includes(entry.source)
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0] || null
}

function isAgentRunSupersededByHumanReview(
  latestAgentRun: CodevalancheWorkspaceAgentLoopRun | null,
  latestHumanReviewActivity: CodevalancheWorkspaceActivityEntry | null,
) {
  if (!latestAgentRun || !latestHumanReviewActivity) {
    return false
  }
  const agentAt = Date.parse(latestAgentRun.completedAt || latestAgentRun.startedAt)
  const reviewAt = Date.parse(latestHumanReviewActivity.createdAt)
  return Number.isFinite(agentAt) && Number.isFinite(reviewAt) && reviewAt > agentAt
}

function mapStabilizationStatus(
  latestStabilization: Awaited<ReturnType<typeof readWorkspaceStabilizationHistory>>["reports"][number] | null,
): CodevalancheWorkspaceReadinessStatus {
  if (!latestStabilization) {
    return "warn"
  }
  return latestStabilization.status
}
