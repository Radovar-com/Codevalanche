/** What an evaluation run found, as its saved record keeps it. */
export type CodevalancheWorkspaceAgentLoopEvaluationReport = {
  findings: {
    title: string
    detail: string
    severity: "info" | "warning" | "blocker"
    path?: string
  }[]
  recommendations: string[]
  responseContract?: CodevalancheWorkspaceAgentLoopResponseContract
}

/** How the model's structured answer was obtained. */
export type CodevalancheWorkspaceAgentLoopResponseContract = {
  status: "valid" | "recovered" | "fallback"
  invocationCount: number
  issue: string | null
}
