// Workspace code conformance report.
export type CodevalancheWorkspaceConformanceReport = {
  workspaceId: string
  summary: { issueCount: number; errorCount: number; warningCount: number }
  gate: { status: "pass" | "warn" | "blocked"; blockers: string[]; warnings: string[] }
  issues: {
    id: string
    category: "security" | "imports" | "compile" | "path" | "fallback" | "product_quality" | "code_quality"
    severity: "error" | "warning"
    sourceFile: string
    message: string
  }[]
  generatedAt: string
}
