import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentRunControlProjection } from "./codevalancheAgentRunControlProjection.ts"
import type { CodevalancheAgentRunEventsPage } from "./codevalancheAgentRunEventsPage.ts"
import type { CodevalancheAgentRunOsProjectionBundle } from "./codevalancheAgentRunOsProjection.ts"
import type { CodevalancheRuntimeTruth } from "./codevalancheAgentRuntimeTruth.ts"
import type { CodevalancheSubscriptionQuotaCheckpointProjection } from "../ai/subscriptionQuota.ts"

export type CodevalancheAgentApiResponse = {
  requestId: string
  ok: boolean
  runId?: string | null
  state?: CodevalancheAgentRunState
  control?: CodevalancheAgentRunControlProjection // E1 (F01): in place of `state`, only when asked for and nothing came after the cursor
  page?: CodevalancheAgentRunEventsPage // P3: a paged cursor read's events, in place of `events`
  events?: CodevalancheAgentEvent[]
  runtimeTruth?: CodevalancheRuntimeTruth
  codevalancheRun?: CodevalancheAgentRunOsProjectionBundle
  quotaCheckpoint?: CodevalancheSubscriptionQuotaCheckpointProjection
  error?: string
  /** n10-NATIV T6: a start refused because the conversation is busy names the run holding it (not `runId`: no run was made). */
  holdingRunId?: string
}
