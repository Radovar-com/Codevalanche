// Readiness and check results.
export type CodevalancheWorkspaceReadinessStatus = "pass" | "warn" | "blocked"

export type CodevalancheWorkspaceCheckResult = {
  id: string
  label: string
  status: "pass" | "fail" | "skipped"
  command: string | null
  summary: string
  outputTail: string
  durationMs: number
}
