import { z } from "zod"

export const CodevalancheWorkspaceAgentLoopEvaluationReportSchema = z.object({
  findings: z.array(z.object({
    title: z.string().min(1),
    detail: z.string().min(1),
    severity: z.enum(["info", "warning", "blocker"]).prefault("info"),
    path: z.string().min(1).optional(),
  })).max(20).prefault([]),
  recommendations: z.array(z.string().min(1)).max(12).prefault([]),
  responseContract: z.object({
    status: z.enum(["valid", "recovered", "fallback"]),
    invocationCount: z.number().int().min(1).max(2),
    issue: z.string().min(1).max(1_000).nullable(),
  }).optional(),
})

export type CodevalancheWorkspaceAgentLoopEvaluationReport = z.infer<
  typeof CodevalancheWorkspaceAgentLoopEvaluationReportSchema
>
