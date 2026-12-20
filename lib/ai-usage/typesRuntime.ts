export const AI_USAGE_LEDGER_LEGACY_SCHEMA_VERSION = 1 as const
export const AI_USAGE_LEDGER_SCHEMA_VERSION = 2 as const

export type AiUsageLedgerSchemaVersion =
  | typeof AI_USAGE_LEDGER_LEGACY_SCHEMA_VERSION
  | typeof AI_USAGE_LEDGER_SCHEMA_VERSION

export type AiUsageSurface =
  | "codevalanche_agent_loop_plan"
  | "codevalanche_agent_loop_evaluate"
  | "codevalanche_agent_loop_write"
  | "codevalanche_external_agent"
  | "codevalanche_desktop_text_chat"
  | "codevalanche_assistant"
  | "project_assistant"
  | "spec_assistant"

export type AiUsageStatus =
  | "complete"
  | "partial_aborted"
  | "cache_hit"
  | "estimated"
  | "unavailable"
  | "failed"

export type AiUsageSource =
  | "provider_reported"
  | "worker_reported"
  | "cache"
  | "estimated_local"
  | "unavailable"
  | "none"

export type AiBillableStatus =
  | "billable"
  | "non_billable_cache"
  | "unknown"
  | "failed_no_charge"

export type AiTokenCompleteness =
  | "complete"
  | "total_only"
  | "partial"
  | "none"

export type AiProvider =
  | "openai"
  | "gemini"
  | "anthropic"
  | "grok"
  | "zai"
  | "zai-plan"
  | "moonshot"
  | "meta"
  | "deepseek"
  | "codex"
  | "anthropic-cli"
  | "creator-local"
  | "lmstudio"
  | "openai-compatible-local"
  | "openai-compatible-cloud"
  | "mock"
  | "unknown"

export type AiUsageOrchestrationTreeId = `otree_${string}`
export type AiUsageOrchestrationNodeId = `onode_${string}`

export type AiUsageOrchestrationLineageV1 = Readonly<{
  version: 1
  treeId: AiUsageOrchestrationTreeId
  rootNodeId: AiUsageOrchestrationNodeId
  orchestrationNodeId: AiUsageOrchestrationNodeId
  rootRunId: string | null
}>

export type AiUsageEffectiveTreatmentV1 = Readonly<{
  version: "codevalanche-effective-treatment/v1"
  leanContextEnabled: boolean
  sessionTransactionsEnabled: boolean
  deltaPromptEnabled: boolean
}>

export type AiUsageRunSealIntentBindingV1 = Readonly<{
  version: "codevalanche-run-usage-seal-intent/v1"
  tenantId: string
  userId: string
  workspaceId: string
  requestScopeId: string
  conversationId: string
  runId: string
  driverRunId: string
  requestHash: string
  runHash: string
  generation: number
  expectedCount: number
  expectedKeySetDigest: string
}>

export type AiUsageRequestScopeV1 = Readonly<{
  version: "codevalanche-ai-usage-request-scope/v1"
  id: string
  tenantId: string
  userId: string
  workspaceId: string
  conversationId: string
}>

/**
 * Content-free, append-only proof that one concrete model invocation was
 * registered before crossing the provider boundary.
 */
export type AiUsageInvocationIntent = {
  schemaVersion: typeof AI_USAGE_LEDGER_SCHEMA_VERSION
  id: string
  idempotencyKey: string
  eventType: "usage_invocation_intent"
  createdAt: string
  tenantId: string
  userId: string
  workspaceId: string
  requestScopeId: string
  conversationId: string
  runId: string | null
  turnId: string | null
  phase: "preflight" | "main"
  invocationIndex: number
  generation: number
}

/**
 * Append-only settlement marker. It never contains prompts, provider session
 * ids, cwd values, or generated content. `complete` is only authoritative when
 * a server-side verifier recomputes the same exact intent/event set.
 */
export type AiUsageRunSeal = AiUsageRunSealIntentBindingV1 & {
  schemaVersion: typeof AI_USAGE_LEDGER_SCHEMA_VERSION
  id: string
  idempotencyKey: string
  eventType: "run_usage_sealed"
  createdAt: string
  canonicalWatermark: string
  sealAttempt: number
  persistedCount: number
  persistedKeySetDigest: string
  appendHighWatermark: string
  state: "complete" | "degraded"
  sealedAt: string
}

export type AiUsageEventContext = {
  workspaceId?: string
  workspaceNameSnapshot?: string
  projectId?: string
  projectNameSnapshot?: string
  specId?: string
  conversationId?: string
  messageId?: string
  runId?: string
  turnId?: string
  invocationIndex: number
  snapshotId?: string
  /**
   * Canonical orchestration identity only. Legacy v1 records never infer this
   * value, and provider session, prompt, or cwd data must not be stored here.
   */
  orchestrationLineage?: AiUsageOrchestrationLineageV1
}

/**
 * Physical storage attribution for one exact provider session candidate.
 * Counts and bytes cover only the candidate created by this invocation, so
 * batch aggregation never double-counts a resumed parent. The amplification
 * value is candidate-file bytes / actual provider prompt bytes, in milli-units;
 * inspection duration keeps benchmark-only traversal overhead separately visible.
 */
export type AiProviderSessionStorageTelemetry = {
  version: "codevalanche-provider-session-storage/v1"
  status: "not_applicable" | "available" | "unavailable"
  reason: string | null
  fileCount: number | null
  totalBytes: number | null
  maxFileBytes: number | null
  promptStorageAmplificationMilli: number | null
  inspectionDurationMs: number | null
}

/**
 * Content-free provider continuation metrics attached to one usage event.
 * Every identifier is a truncated digest. Prompts, cwd values and raw provider
 * session ids are intentionally absent from the durable schema.
 */
export type AiProviderSessionTelemetry = {
  version: "codevalanche-provider-session-telemetry/v1"
  provider: "anthropic-cli"
  /** Added compatibly to v1; new Codevalanche runtimes always emit it. */
  providerExecutableSha256?: string | null
  sessionMode: "stateless" | "create" | "fork"
  outcome: "stateless" | "open" | "provider_terminal" | "committed" | "aborted" | "conflict" | "failed"
  sessionAttempted: boolean
  bypassReason: string | null
  logicalSessionHash: string | null
  turnHash: string | null
  attemptHash: string | null
  baseHeadHash: string | null
  candidateHash: string | null
  fullPromptBytes: number | null
  actualProviderPromptBytes: number | null
  deltaUsed: boolean | null
  providerProcessSpawnMs: number | null
  providerDurationMs: number | null
  providerApiDurationMs: number | null
  providerTtftMs: number | null
  providerTtftStreamMs: number | null
  providerTimeToRequestMs: number | null
  providerTimeToRequestFromSpawnMs: number | null
  providerNumTurns: number | null
  providerAttemptCount: number | null
  inputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  outputTokens: number | null
  reasoningTokens: number | null
  storage: AiProviderSessionStorageTelemetry
}

/**
 * Content-free proof captured only after a provider result reaches its
 * terminal boundary. This deliberately excludes prompts, cwd and provider
 * session identifiers. The evidence basis states what Codevalanche can prove: the
 * provider runtime completed with this exact model. Reasoning effort remains
 * nullable and must never be inferred from a request or CLI argument.
 */
export type AiProviderExecutionTelemetry = {
  version: "codevalanche-provider-execution-telemetry/v1"
  provider: "anthropic-cli" | "grok"
  selectedModelId: string
  executedModelId: string
  executedReasoningEffort: string | null
  evidenceBasis: "provider_terminal_diagnostics"
}

export type AiUsageEventMetadata = {
  recorderVersion?: string
  failureReason?: string
  partialOutput?: boolean
  interruptionAborted?: boolean
  cacheKeyHash?: string
  requestIdAnchor?: string
  promptVersion?: string
  systemPromptHash?: string
  payloadHashAlgorithm?: "hmac-sha256-v1" | "sha256-v1"
  optimizationTier?: "0" | "1" | "2" | "3"
  identitySource?: "session_context" | "tenant_context" | "local_dev_fallback" | "orphan"
  orphanIdentity?: boolean
  legacyImport?: boolean
  importedAt?: string
  legacyUsageSource?: "provider" | "unavailable" | "cache"
  effectiveTreatment?: AiUsageEffectiveTreatmentV1
  providerSession?: AiProviderSessionTelemetry
  providerExecution?: AiProviderExecutionTelemetry
  /** Content-free link to the durable pre-provider invocation intent. */
  invocationIntentId?: string
  /** Logical request-scope identity; never the transport request id. */
  requestScopeId?: string
  /** Opaque durable reservation binding for one physical provider attempt. */
  spendReservationId?: string
  physicalAttemptOrdinal?: number
  reservedTokenCount?: number
  /** Distinguishes provider measurements from conservative reservation bounds. */
  spendAccountingBasis?: "provider_exact" | "conservative_bound"
  /** Content-free skill ids selected for this invocation, used by Profile activity. */
  profileSkillIds?: string[]
}

export type AiUsageEvent = {
  schemaVersion: AiUsageLedgerSchemaVersion
  id: string
  idempotencyKey: string
  eventType: "usage"
  createdAt: string
  tenantId: string
  userId: string
  surface: AiUsageSurface
  provider: AiProvider
  modelId: string
  providerRequestId?: string | null
  usageStatus: AiUsageStatus
  usageSource: AiUsageSource
  billableStatus: AiBillableStatus
  tokenCompleteness: AiTokenCompleteness
  inputTokens: number
  outputTokens: number
  totalTokens: number
  /** Provider prompt-cache reads. Null means the provider did not report it. */
  cachedInputTokens: number | null
  /** Provider prompt-cache writes. Optional for historical v1 ledger records. */
  cacheCreationInputTokens?: number | null
  /** Provider hidden reasoning output. Null means the provider did not report it. */
  reasoningOutputTokens: number | null
  imageUnits: number
  documentPages: number
  context: AiUsageEventContext
  durationMs?: number | null
  metadata?: AiUsageEventMetadata
}

export type AiUsageCorrectionEvent = {
  schemaVersion: AiUsageLedgerSchemaVersion
  id: string
  eventType: "correction"
  createdAt: string
  tenantId: string
  correctsEventId: string
  reason: "token_fix" | "context_link" | "manual_audit"
  deltaInputTokens: number
  deltaOutputTokens: number
  deltaTotalTokens: number
  correctionPatch?: {
    context?: Partial<AiUsageEventContext>
    metadata?: Pick<AiUsageEventMetadata, "failureReason" | "cacheKeyHash">
  }
  note?: string
}
