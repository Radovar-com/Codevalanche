import { z } from "zod"
import { CodevalancheWorkspaceTemplateIdSchema } from "./shared.ts"

// Handoff and developer review schemas.
const CodevalancheWorkspaceHandoffRouteSchema = z.object({
  path: z.string().min(1),
  sourceFile: z.string().min(1),
})

const CodevalancheWorkspaceHandoffSummarySchema = z.object({
  workspaceId: z.string().min(1),
  workspaceName: z.string().min(1),
  templateId: CodevalancheWorkspaceTemplateIdSchema,
  totalFileCount: z.number().int().nonnegative(),
  routeCount: z.number().int().nonnegative(),
  snapshotCount: z.number().int().nonnegative(),
  activityCount: z.number().int().nonnegative(),
  assistantTurnCount: z.number().int().nonnegative(),
  stabilizationRunCount: z.number().int().nonnegative(),
  latestStabilizationStatus: z.enum(["pass", "warn", "blocked"]).nullable(),
  latestStabilizationCompletedAt: z.string().datetime().nullable(),
  gitInitialized: z.boolean(),
  latestCommitSha: z.string().min(7).nullable(),
  fileCountsByExtension: z.record(z.string(), z.number().int().nonnegative()),
})

const CodevalancheWorkspaceHandoffQualitySummarySchema = z.object({
  status: z.enum(["pass", "warn", "blocked"]),
  issueCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  fallbackFileCount: z.number().int().nonnegative(),
  reasons: z.array(z.string().min(1)),
})

const CodevalancheWorkspaceHandoffReportSchema = z.object({
  workspaceId: z.string().min(1),
  summary: CodevalancheWorkspaceHandoffSummarySchema,
  routes: z.array(CodevalancheWorkspaceHandoffRouteSchema),
  qualitySummary: CodevalancheWorkspaceHandoffQualitySummarySchema,
  latestAssistantSummary: z.string().nullable(),
  latestActivitySummary: z.string().nullable(),
  exportedAt: z.string().datetime(),
})



export type CodevalancheWorkspaceHandoffReport = z.infer<typeof CodevalancheWorkspaceHandoffReportSchema>



const CodevalancheWorkspaceHandoffCommitSchema = z.object({
  sha: z.string().min(7),
  message: z.string().min(1),
  createdAt: z.string().datetime(),
})

const CodevalancheWorkspaceHandoffReadinessGateSchema = z.object({
  status: z.enum(["pass", "warn", "blocked"]),
  issueCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  reasonCount: z.number().int().nonnegative(),
  reasons: z.array(z.string().min(1)),
})

const CodevalancheWorkspaceDeveloperReviewNotesSchema = z.object({
  title: z.string().min(1),
  body: z.string().min(1),
  checklist: z.array(z.string().min(1)),
})

const CodevalancheWorkspaceDeveloperHandoffPackageReportSchema = z.object({
  workspaceId: z.string().min(1),
  workspaceName: z.string().min(1),
  branchSuggestion: z.string().min(1),
  gitInitialized: z.boolean(),
  patchAvailable: z.boolean(),
  baseCommitSha: z.string().min(7).nullable(),
  headCommitSha: z.string().min(7).nullable(),
  commitCount: z.number().int().nonnegative(),
  changedFiles: z.array(z.string().min(1)),
  latestCommitMessage: z.string().nullable(),
  latestAssistantSummary: z.string().nullable(),
  latestActivitySummary: z.string().nullable(),
  readinessGate: CodevalancheWorkspaceHandoffReadinessGateSchema,
  reviewNotes: CodevalancheWorkspaceDeveloperReviewNotesSchema,
  handoffSummary: CodevalancheWorkspaceHandoffSummarySchema,
  commits: z.array(CodevalancheWorkspaceHandoffCommitSchema),
  exportedAt: z.string().datetime(),
})



export type CodevalancheWorkspaceDeveloperHandoffPackageReport = z.infer<typeof CodevalancheWorkspaceDeveloperHandoffPackageReportSchema>
