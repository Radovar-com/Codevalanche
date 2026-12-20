import { z } from "zod"
import { CodevalancheWorkspaceAgentToolNameSchema } from "./shared.ts"

// Readiness, checks, stabilization, metrics, and release-gate schemas.
export const CodevalancheWorkspaceReadinessStatusSchema = z.enum(["pass", "warn", "blocked"])



export type CodevalancheWorkspaceReadinessStatus = z.infer<typeof CodevalancheWorkspaceReadinessStatusSchema>



const CodevalancheWorkspaceReadinessCriterionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  status: CodevalancheWorkspaceReadinessStatusSchema,
  summary: z.string().min(1),
  evidence: z.array(z.string().min(1)),
})



export type CodevalancheWorkspaceReadinessCriterion = z.infer<typeof CodevalancheWorkspaceReadinessCriterionSchema>



export const CodevalancheWorkspaceReadinessReportSchema = z.object({
  workspaceId: z.string().min(1),
  workspaceName: z.string().min(1),
  overallStatus: CodevalancheWorkspaceReadinessStatusSchema,
  readyForDeveloperReview: z.boolean(),
  readyForZipHandoff: z.boolean(),
  blockingCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  criteria: z.array(CodevalancheWorkspaceReadinessCriterionSchema),
  generatedAt: z.string().datetime(),
})



export type CodevalancheWorkspaceReadinessReport = z.infer<typeof CodevalancheWorkspaceReadinessReportSchema>



const CodevalancheWorkspaceCheckStatusSchema = z.enum(["pass", "fail", "skipped"])

export const CodevalancheWorkspaceCheckResultSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  status: CodevalancheWorkspaceCheckStatusSchema,
  command: z.string().min(1).nullable(),
  summary: z.string().min(1),
  outputTail: z.string(),
  durationMs: z.number().int().nonnegative(),
})



export type CodevalancheWorkspaceCheckResult = z.infer<typeof CodevalancheWorkspaceCheckResultSchema>



export const CodevalancheWorkspaceChecksReportSchema = z.object({
  workspaceId: z.string().min(1),
  executionMode: z.enum(["local", "e2b", "not_run", "unknown"]).optional(),
  status: z.enum(["pass", "fail", "skipped", "not_run"]),
  passCount: z.number().int().nonnegative(),
  failCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  checks: z.array(CodevalancheWorkspaceCheckResultSchema),
  generatedAt: z.string().datetime(),
})



export type CodevalancheWorkspaceChecksReport = z.infer<typeof CodevalancheWorkspaceChecksReportSchema>


const CodevalancheWorkspaceStabilizationStepSchema = z.object({
  iteration: z.number().int().positive(),
  toolName: CodevalancheWorkspaceAgentToolNameSchema,
  status: z.enum(["success", "error"]),
  summary: z.string().min(1),
  changedPaths: z.array(z.string().min(1)),
  durationMs: z.number().int().nonnegative(),
})






const CodevalancheWorkspaceStabilizationIterationSchema = z.object({
  index: z.number().int().positive(),
  changedPaths: z.array(z.string().min(1)),
  stoppedBecause: z.string().min(1),
})






const CodevalancheWorkspaceStabilizationReportSchema = z.object({
  workspaceId: z.string().min(1),
  status: CodevalancheWorkspaceReadinessStatusSchema,
  summary: z.string().min(1),
  changedPaths: z.array(z.string().min(1)),
  iterationsRun: z.number().int().nonnegative(),
  steps: z.array(CodevalancheWorkspaceStabilizationStepSchema),
  iterations: z.array(CodevalancheWorkspaceStabilizationIterationSchema),
  readinessBefore: CodevalancheWorkspaceReadinessReportSchema,
  readinessAfter: CodevalancheWorkspaceReadinessReportSchema,
  checksBefore: CodevalancheWorkspaceChecksReportSchema,
  checksAfter: CodevalancheWorkspaceChecksReportSchema,
  conformanceIssueCountBefore: z.number().int().nonnegative(),
  conformanceIssueCountAfter: z.number().int().nonnegative(),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime(),
  durationMs: z.number().int().nonnegative(),
})



export type CodevalancheWorkspaceStabilizationReport = z.infer<
  typeof CodevalancheWorkspaceStabilizationReportSchema
>



export const CodevalancheWorkspaceStabilizationHistorySchema = z.object({
  workspaceId: z.string().min(1),
  reports: z.array(CodevalancheWorkspaceStabilizationReportSchema),
})



export type CodevalancheWorkspaceStabilizationHistory = z.infer<
  typeof CodevalancheWorkspaceStabilizationHistorySchema
>
