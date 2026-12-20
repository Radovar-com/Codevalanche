import type { CodevalancheAgentDurableRunSummary } from "../agent/codevalancheAgentDurableEventLogIndex.ts"
import type { CodevalancheNativePermission } from "../ai/codevalancheNativePermission.ts"

export type CodevalancheDesktopWorkspaceMutationSummarySnapshot = {
  /** True only for a complete snapshot taken from the verified durable index. */
  readonly verified: true
  readonly summaries: readonly CodevalancheAgentDurableRunSummary[]
  readonly totalRuns: number
}

export type CodevalancheDesktopWorkspaceMutationObservationOptions = {
  readonly runId: string
  readonly workspaceId: string
  readonly executionMode: CodevalancheNativePermission | null | undefined
  readonly readSummarySnapshot: () => CodevalancheDesktopWorkspaceMutationSummarySnapshot | null
  /** Null means worker liveness could not be established. */
  readonly isRunWorkerActive?: (runId: string) => boolean | null
  readonly now?: () => string
}
