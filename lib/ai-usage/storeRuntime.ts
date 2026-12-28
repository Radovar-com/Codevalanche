import type {
  AiBillableStatus,
  AiProvider,
  AiUsageCorrectionEvent,
  AiUsageEvent,
  AiUsageInvocationIntent,
  AiUsageRunSeal,
  AiUsageStatus,
  AiUsageSurface,
} from "./typesRuntime.ts"

export type AiUsageQueryFilter = {
  from?: string
  to?: string
  tenantId: string
  userId?: string
  workspaceId?: string
  projectId?: string
  specId?: string
  conversationId?: string
  runId?: string
  turnId?: string
  surface?: AiUsageSurface
  provider?: AiProvider
  modelId?: string
  promptVersion?: string
  usageStatus?: AiUsageStatus
  limit?: number
  cursor?: string
}

export type AiUsageAggregateBucket = {
  key: string
  totalEvents: number
  totalInputTokens: number
  totalOutputTokens: number
}

export type AiUsageQueryAggregate = {
  totalEvents: number
  totalInputTokens: number
  totalOutputTokens: number
  byDay: AiUsageAggregateBucket[]
  byUser: AiUsageAggregateBucket[]
  byProvider: AiUsageAggregateBucket[]
  byModel: AiUsageAggregateBucket[]
  bySurface: AiUsageAggregateBucket[]
  byBillableStatus: Array<AiUsageAggregateBucket & { key: AiBillableStatus }>
  byUsageStatus: Array<AiUsageAggregateBucket & { key: AiUsageStatus }>
}

export type AiUsageQueryResult = {
  events: AiUsageEvent[]
  aggregate: AiUsageQueryAggregate
  hasMore: boolean
  nextCursor?: string
}

export type AppendResult =
  | { ok: true; deduplicated: false }
  | { ok: true; deduplicated: true; existingEventId: string }
  | { ok: false; error: "validation" | "storage" | "unavailable"; reason: string }

export type AiUsageStoreHealth = {
  available: boolean
  lastSuccessfulAppendAt: string | null
  spoolDepth: number
  droppedTotal: number
}

export type AiUsageRunEvidenceFilter = {
  tenantId: string
  userId: string
  workspaceId: string
  requestScopeId: string
}

type AiUsageRunEvidence = {
  intents: AiUsageInvocationIntent[]
  events: AiUsageEvent[]
  seals: AiUsageRunSeal[]
  appendHighWatermark: string
}

export interface AiUsageLedgerStore {
  appendUsageEvent(event: AiUsageEvent): Promise<AppendResult>
  appendCorrectionEvent(event: AiUsageCorrectionEvent): Promise<AppendResult>
  /** Optional for backwards-compatible custom stores; evidence mode fails closed when absent. */
  appendUsageInvocationIntent?(intent: AiUsageInvocationIntent): Promise<AppendResult>
  /** Optional for backwards-compatible custom stores; evidence mode fails closed when absent. */
  appendRunUsageSeal?(seal: AiUsageRunSeal): Promise<AppendResult>
  /** Exact, unpaged authority read used by run settlement verification. */
  queryRunUsageEvidence?(filter: AiUsageRunEvidenceFilter): Promise<AiUsageRunEvidence>
  query(filter: AiUsageQueryFilter): Promise<AiUsageQueryResult>
  health(): Promise<AiUsageStoreHealth>
}
