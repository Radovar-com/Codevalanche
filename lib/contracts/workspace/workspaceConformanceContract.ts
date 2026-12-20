import { z } from "zod"

// Workspace code conformance report schemas.
const CodevalancheWorkspaceConformanceSeveritySchema = z.enum(["error", "warning"])

const CodevalancheWorkspaceConformanceIssueSchema = z.object({
  id: z.string().min(1),
  category: z.enum(["security", "imports", "compile", "path", "fallback", "product_quality", "code_quality"]),
  severity: CodevalancheWorkspaceConformanceSeveritySchema,
  sourceFile: z.string().min(1),
  message: z.string().min(1),
})



export type CodevalancheWorkspaceConformanceIssue = z.infer<typeof CodevalancheWorkspaceConformanceIssueSchema>



const CodevalancheWorkspaceConformanceSummarySchema = z.object({
  issueCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
})

const CodevalancheWorkspaceConformanceGateSchema = z.object({
  status: z.enum(["pass", "warn", "blocked"]),
  blockers: z.array(z.string().min(1)),
  warnings: z.array(z.string().min(1)),
})



export type CodevalancheWorkspaceConformanceGate = z.infer<
  typeof CodevalancheWorkspaceConformanceGateSchema
>



export const CodevalancheWorkspaceConformanceReportSchema = z.object({
  workspaceId: z.string().min(1),
  summary: CodevalancheWorkspaceConformanceSummarySchema,
  gate: CodevalancheWorkspaceConformanceGateSchema.prefault({
    status: "warn",
    blockers: [],
    warnings: ["Conformance gate metadata was added after this report shape was introduced."],
  }),
  issues: z.array(CodevalancheWorkspaceConformanceIssueSchema),
  generatedAt: z.string().datetime(),
})

export type CodevalancheWorkspaceConformanceReport = z.infer<typeof CodevalancheWorkspaceConformanceReportSchema>
