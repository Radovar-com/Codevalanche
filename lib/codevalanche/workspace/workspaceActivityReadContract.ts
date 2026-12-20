import type { CodevalancheDiffStatsSnapshot } from "./diff-stats/diffStatTypes.ts"

export type CodevalancheWorkspaceActivityEnvironmentSnapshot = {
  generatedAt: string
  isGitRepo: boolean
  repositoryRoot: string | null
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number | null
  behind: number | null
  additions: number | null
  deletions: number | null
  changedFileCount: number
  repository: { nameWithOwner: string; url: string } | null
  /** Absent on legacy responses; never interpret absence as zero changes. */
  diffStats?: CodevalancheDiffStatsSnapshot | null
}
