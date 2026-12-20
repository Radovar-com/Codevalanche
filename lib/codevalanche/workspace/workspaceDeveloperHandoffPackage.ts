import type {
  CodevalancheWorkspaceActivityEntry,
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceAgentLoopPreflight,
  CodevalancheWorkspaceDeveloperHandoffPackageReport as CodevalancheWorkspaceDeveloperHandoffReport,
} from "./workspaceSchemas.ts"
import { readWorkspaceActivity } from "./workspaceActivity.ts"
import { readWorkspaceAgentLoopHistory } from "./workspaceAgentLoopHistory.ts"
import { readWorkspaceAssistantHistory } from "./workspaceAssistantHistory.ts"
import { readCodevalancheWorkspaceChecksReport } from "./workspaceChecks.ts"
import { buildWorkspaceConformanceReport } from "./workspaceConformance.ts"
import {
  buildWorkspaceGitDiffPatch,
  getWorkspaceGitHeadSha,
  getWorkspaceGitRootCommitSha,
  listWorkspaceGitChangedFiles,
  listWorkspaceGitCommits,
} from "./workspaceGit.ts"
import { buildWorkspaceHandoffReport } from "./workspaceHandoff.ts"
import type { WorkspaceReportComputationContext } from "./workspaceReportComputationContext.ts"
import { readWorkspaceStabilizationHistory } from "./workspaceStabilization.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"

export async function buildWorkspaceDeveloperHandoffPackage(
  workspaceId: string,
  options: {
    currentAgentPreflight?: {
      runId?: string
      preflight: CodevalancheWorkspaceAgentLoopPreflight
    }
    reportContext?: WorkspaceReportComputationContext
  } = {},
): Promise<{
  report: CodevalancheWorkspaceDeveloperHandoffReport
  patch: string
}> {
  const context = options.reportContext
  const workspace = context ? await context.workspace() : await getCodevalancheWorkspace(workspaceId)
  const [handoffReport, conformanceReport, activity, assistantHistory, checksReport, agentLoopHistory, stabilizationHistory] = await Promise.all([
    context ? context.handoffReport() : buildWorkspaceHandoffReport(workspace.id),
    context ? context.conformanceReport() : buildWorkspaceConformanceReport(workspace.id),
    context ? context.activity() : readWorkspaceActivity({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }),
    context ? context.assistantHistory() : readWorkspaceAssistantHistory(workspace.id),
    context ? context.checksReport() : readCodevalancheWorkspaceChecksReport(workspace.id),
    context ? context.agentLoopHistory() : readWorkspaceAgentLoopHistory({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }),
    context ? context.stabilizationHistory() : readWorkspaceStabilizationHistory({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }),
  ])
  const branchSuggestion = buildWorkspaceHandoffBranchName(workspace.slug)
  const latestAgentRun = agentLoopHistory.runs.at(-1) || null
  const latestHumanReviewActivity = findLatestHumanReviewActivity(activity.entries)
  const agentPreflightSuperseded = isAgentRunSupersededByHumanReview(latestAgentRun, latestHumanReviewActivity)
  const latestStabilization = stabilizationHistory.reports.at(-1) || null

  if (!workspace.gitInitialized) {
    const readinessGate = buildWorkspaceHandoffReadinessGate({
      conformanceReport,
      checksReport,
      latestAgentRun,
      agentPreflightSuperseded,
      latestHumanReviewActivity,
      latestStabilization,
      currentAgentPreflight: options.currentAgentPreflight,
    })
    return {
      report: {
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        branchSuggestion,
        gitInitialized: false,
        patchAvailable: false,
        baseCommitSha: null,
        headCommitSha: null,
        commitCount: 0,
        changedFiles: [],
        latestCommitMessage: null,
        latestAssistantSummary: assistantHistory.turns.at(-1)?.summary ?? null,
        latestActivitySummary: activity.entries.at(-1)?.summary ?? null,
        readinessGate: readinessGate,
        reviewNotes: buildWorkspaceHandoffReviewNotes({
          workspaceName: workspace.name,
          branchSuggestion,
          changedFiles: [],
          readinessGate,
          handoffSummary: handoffReport.summary,
          latestAssistantSummary: assistantHistory.turns.at(-1)?.summary ?? null,
        }),
        handoffSummary: handoffReport.summary,
        commits: [],
        exportedAt: new Date().toISOString(),
      },
      patch: "",
    }
  }

  const [headCommitSha, baseCommitSha, commits] = await Promise.all([
    getWorkspaceGitHeadSha(workspace.rootDir),
    getWorkspaceGitRootCommitSha(workspace.rootDir),
    listWorkspaceGitCommits({
      workspaceRoot: workspace.rootDir,
      limit: 20,
    }),
  ])

  const patch = baseCommitSha && headCommitSha
    ? await buildWorkspaceGitDiffPatch({
      workspaceRoot: workspace.rootDir,
      baseSha: baseCommitSha,
      headSha: headCommitSha,
    })
    : ""

  const changedFiles = baseCommitSha && headCommitSha
    ? await listWorkspaceGitChangedFiles({
      workspaceRoot: workspace.rootDir,
      baseSha: baseCommitSha,
      headSha: headCommitSha,
    })
    : []

  const readinessGate = buildWorkspaceHandoffReadinessGate({
    conformanceReport,
    checksReport,
    latestAgentRun,
    agentPreflightSuperseded,
    latestHumanReviewActivity,
    latestStabilization,
    currentAgentPreflight: options.currentAgentPreflight,
  })
  return {
    report: {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      branchSuggestion,
      gitInitialized: true,
      patchAvailable: patch.trim().length > 0,
      baseCommitSha,
      headCommitSha,
      commitCount: commits.length,
      changedFiles,
      latestCommitMessage: commits[0]?.message ?? null,
      latestAssistantSummary: assistantHistory.turns.at(-1)?.summary ?? null,
      latestActivitySummary: activity.entries.at(-1)?.summary ?? null,
      readinessGate: readinessGate,
      reviewNotes: buildWorkspaceHandoffReviewNotes({
        workspaceName: workspace.name,
        branchSuggestion,
        changedFiles,
        readinessGate,
        handoffSummary: handoffReport.summary,
        latestAssistantSummary: assistantHistory.turns.at(-1)?.summary ?? null,
      }),
      handoffSummary: handoffReport.summary,
      commits,
      exportedAt: new Date().toISOString(),
    },
    patch,
  }
}

function buildWorkspaceHandoffBranchName(slug: string) {
  const date = new Date()
  const stamp = [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
    String(date.getUTCHours()).padStart(2, "0"),
    String(date.getUTCMinutes()).padStart(2, "0"),
  ].join("")

  return `codex/workspace-${slug}-${stamp}`
}

function buildWorkspaceHandoffReviewNotes(input: {
  workspaceName: string
  branchSuggestion: string
  changedFiles: string[]
  readinessGate: CodevalancheWorkspaceDeveloperHandoffReport["readinessGate"]
  handoffSummary: CodevalancheWorkspaceDeveloperHandoffReport["handoffSummary"]
  latestAssistantSummary: string | null
}) {
  const title = `Codevalanche V2 Developer Review: ${input.workspaceName}`
  const checklist = [
    `Readiness gate reviewed: ${input.readinessGate.status}`,
    `Routes reviewed: ${input.handoffSummary.routeCount}`,
    `Changed files reviewed: ${input.changedFiles.length}`,
    `Agent preflight reviewed: ${input.handoffSummary.assistantTurnCount > 0 ? "required" : "not available"}`,
    `Stabilization reviewed: ${input.handoffSummary.stabilizationRunCount} run(s)`,
    "Preview verified from generated workspace code",
    "Tier 1 extraction attached in workspace export",
  ]
  const body = [
    "## Summary",
    "",
    input.latestAssistantSummary || "Codevalanche V2 generated an inspectable workspace artifact.",
    "",
    "## Workspace",
    "",
    `- Branch suggestion: ${input.branchSuggestion}`,
    `- Routes: ${input.handoffSummary.routeCount}`,
    `- Files: ${input.handoffSummary.totalFileCount}`,
    "",
    "## Readiness Gate",
    "",
    `- Status: ${input.readinessGate.status}`,
    `- Issues: ${input.readinessGate.issueCount}`,
    ...input.readinessGate.reasons.map((reason) => `- ${reason}`),
    "",
    "## Changed Files",
    "",
    ...(input.changedFiles.length > 0
      ? input.changedFiles.map((file) => `- ${file}`)
      : ["- No git diff is available yet."]),
    "",
    "## Checklist",
    "",
    ...checklist.map((item) => `- [ ] ${item}`),
    "",
  ].join("\n")

  return {
    title,
    body,
    checklist,
  } satisfies CodevalancheWorkspaceDeveloperHandoffReport["reviewNotes"]
}

function buildWorkspaceHandoffReadinessGate(input: {
  conformanceReport: Awaited<ReturnType<typeof buildWorkspaceConformanceReport>>
  checksReport: Awaited<ReturnType<typeof readCodevalancheWorkspaceChecksReport>>
  latestAgentRun: Awaited<ReturnType<typeof readWorkspaceAgentLoopHistory>>["runs"][number] | null
  agentPreflightSuperseded: boolean
  latestHumanReviewActivity: CodevalancheWorkspaceActivityEntry | null
  latestStabilization: Awaited<ReturnType<typeof readWorkspaceStabilizationHistory>>["reports"][number] | null
  currentAgentPreflight?: {
    runId?: string
    preflight: CodevalancheWorkspaceAgentLoopPreflight
  }
}) {
  const categories = new Set(input.conformanceReport.issues.map((issue) => issue.category))
  const reasons: string[] = []
  const agentPreflightEvidence = resolveHandoffAgentPreflightEvidence({
    currentAgentPreflight: input.currentAgentPreflight,
    latestAgentRun: input.latestAgentRun,
    agentPreflightSuperseded: input.agentPreflightSuperseded,
  })

  if (categories.has("fallback")) {
    reasons.push("Fallback-generated artifacts remain in the workspace and should be rewritten before ZIP handoff.")
  }
  if (input.checksReport.status === "fail") {
    reasons.push("Workspace checks are failing and block developer handoff.")
  } else if (input.checksReport.status === "not_run") {
    reasons.push("Workspace checks have not been run; developer handoff requires fresh check evidence.")
  } else if (input.checksReport.status === "skipped") {
    reasons.push("Workspace checks were skipped, usually because dependencies are not installed.")
  }
  if (!agentPreflightEvidence.preflight) {
    reasons.push("No audited agent loop run is recorded for this workspace.")
  } else if (agentPreflightEvidence.preflight.status === "blocked" && agentPreflightEvidence.supersededByHumanReview) {
    reasons.push(`Latest blocked agent preflight was superseded by a later human file review${input.latestHumanReviewActivity ? ` (${input.latestHumanReviewActivity.source}).` : "."}`)
  } else if (agentPreflightEvidence.preflight.status === "blocked") {
    reasons.push(`${formatHandoffAgentPreflightSource(agentPreflightEvidence.source)} agent preflight was blocked and must be resolved before developer handoff.`)
  } else {
    if (agentPreflightEvidence.preflight.highRiskWriteCount > 0) {
      reasons.push(`${agentPreflightEvidence.preflight.highRiskWriteCount} high-risk write(s) were accepted by the ${formatHandoffAgentPreflightSource(agentPreflightEvidence.source).toLowerCase()} agent preflight.`)
    }
    if (agentPreflightEvidence.preflight.rejectedWriteCount > 0) {
      reasons.push(`${agentPreflightEvidence.preflight.rejectedWriteCount} proposed write(s) were rejected by the ${formatHandoffAgentPreflightSource(agentPreflightEvidence.source).toLowerCase()} agent preflight.`)
    }
  }
  if (!input.latestStabilization) {
    reasons.push("No stabilization pass is recorded; run stabilization before developer handoff review.")
  } else if (input.latestStabilization.status === "blocked") {
    reasons.push("Latest stabilization pass is blocked.")
  } else if (input.latestStabilization.status === "warn") {
    reasons.push("Latest stabilization pass completed with warnings.")
  }

  const status = input.conformanceReport.summary.errorCount > 0 ||
    categories.has("fallback") ||
    input.checksReport.status === "fail" ||
    (agentPreflightEvidence.preflight?.status === "blocked" && !agentPreflightEvidence.supersededByHumanReview) ||
    input.latestStabilization?.status === "blocked"
    ? "blocked"
    : input.conformanceReport.summary.issueCount > 0 ||
      input.checksReport.status !== "pass" ||
      !agentPreflightEvidence.preflight ||
      (agentPreflightEvidence.preflight.highRiskWriteCount > 0 && !agentPreflightEvidence.supersededByHumanReview) ||
      (agentPreflightEvidence.preflight.rejectedWriteCount > 0 && !agentPreflightEvidence.supersededByHumanReview) ||
      !input.latestStabilization ||
      input.latestStabilization.status !== "pass"
      ? "warn"
      : "pass"

  return {
    status,
    issueCount: input.conformanceReport.summary.issueCount,
    errorCount: input.conformanceReport.summary.errorCount,
    warningCount: input.conformanceReport.summary.warningCount,
    reasonCount: reasons.length,
    reasons: reasons.length > 0
      ? reasons
      : [
        status === "pass"
          ? "Workspace is ready for ZIP handoff from the current conformance perspective."
          : "Workspace has non-blocking conformance warnings that should be reviewed before developer handoff.",
      ],
  } satisfies CodevalancheWorkspaceDeveloperHandoffReport["readinessGate"]
}

type HandoffAgentPreflightEvidence = {
  source: "current" | "latest" | "missing"
  preflight: CodevalancheWorkspaceAgentLoopPreflight | null
  supersededByHumanReview: boolean
}

function resolveHandoffAgentPreflightEvidence(input: {
  currentAgentPreflight?: {
    runId?: string
    preflight: CodevalancheWorkspaceAgentLoopPreflight
  }
  latestAgentRun: CodevalancheWorkspaceAgentLoopRun | null
  agentPreflightSuperseded: boolean
}): HandoffAgentPreflightEvidence {
  if (input.currentAgentPreflight) {
    return {
      source: "current",
      preflight: input.currentAgentPreflight.preflight,
      supersededByHumanReview: false,
    }
  }
  if (input.latestAgentRun) {
    return {
      source: "latest",
      preflight: input.latestAgentRun.plan.preflight,
      supersededByHumanReview: input.agentPreflightSuperseded,
    }
  }
  return {
    source: "missing",
    preflight: null,
    supersededByHumanReview: false,
  }
}

function formatHandoffAgentPreflightSource(source: HandoffAgentPreflightEvidence["source"]) {
  return source === "current" ? "Current" : "Latest"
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
