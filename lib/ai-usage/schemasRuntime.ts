import { z } from "zod"

import {
  AI_USAGE_LEDGER_LEGACY_SCHEMA_VERSION,
  AI_USAGE_LEDGER_SCHEMA_VERSION,
} from "./types.ts"
import type {
  AiProvider,
  AiUsageOrchestrationNodeId,
  AiUsageOrchestrationTreeId,
} from "./types.ts"

const nonEmptyString = z.string().min(1)
const nonNegativeInteger = z.number().int().nonnegative()
const safeNonNegativeInteger = nonNegativeInteger.max(Number.MAX_SAFE_INTEGER)
const safePositiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const nullableNonNegativeInteger = nonNegativeInteger.nullable()
const nullableSafeNonNegativeInteger = z.number().int().nonnegative()
  .max(Number.MAX_SAFE_INTEGER).nullable()
const nullableTruncatedDigest = z.string().regex(/^[0-9a-f]{12}$/).nullable()
const nullableSha256Digest = z.string().regex(/^[0-9a-f]{64}$/).nullable()
const nullableReasonCode = z.string().regex(/^[a-z0-9_]{1,64}$/).nullable()
const sha256Digest = z.string().regex(/^[0-9a-f]{64}$/)
const invocationIntentId = z.string().regex(/^aiui_[0-9a-f-]{36}$/)
const requestScopeId = z.string().regex(/^aiurs_[0-9a-f]{64}$/)
const orchestrationTreeId = z.string()
  .regex(/^otree_[A-Za-z0-9-]+$/)
  .transform((value): AiUsageOrchestrationTreeId => value as AiUsageOrchestrationTreeId)
const orchestrationNodeId = z.string()
  .regex(/^onode_[A-Za-z0-9-]+$/)
  .transform((value): AiUsageOrchestrationNodeId => value as AiUsageOrchestrationNodeId)

const AI_USAGE_PERSISTED_IDENTIFIER_RENAMES = new Map<string, string>([
  ["creator_agent_loop_plan", "codevalanche_agent_loop_plan"],
  ["creator_agent_loop_evaluate", "codevalanche_agent_loop_evaluate"],
  ["creator_agent_loop_write", "codevalanche_agent_loop_write"],
  ["creator_external_agent", "codevalanche_external_agent"],
  ["creator_desktop_text_chat", "codevalanche_desktop_text_chat"],
  ["creator_assistant", "codevalanche_assistant"],
  ["codevalanche-local", "creator-local"],
  ["creator-provider-session-storage/v1", "codevalanche-provider-session-storage/v1"],
  ["creator-provider-session-telemetry/v1", "codevalanche-provider-session-telemetry/v1"],
  ["creator-provider-execution-telemetry/v1", "codevalanche-provider-execution-telemetry/v1"],
  ["creator-effective-treatment/v1", "codevalanche-effective-treatment/v1"],
  ["creator-run-usage-seal-intent/v1", "codevalanche-run-usage-seal-intent/v1"],
  ["creator-ai-usage-request-scope/v1", "codevalanche-ai-usage-request-scope/v1"],
])

function acceptRenamedAiUsageIdentifier<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(
    (value) => typeof value === "string"
      ? AI_USAGE_PERSISTED_IDENTIFIER_RENAMES.get(value) ?? value
      : value,
    schema,
  )
}

const persistedAiUsageModelId = nonEmptyString.transform((value) =>
  value.startsWith("codevalanche-local:")
    ? `creator-local:${value.slice("codevalanche-local:".length)}`
    : value
)

export const AiUsageSurfaceSchema = acceptRenamedAiUsageIdentifier(z.enum([
  "codevalanche_agent_loop_plan",
  "codevalanche_agent_loop_evaluate",
  "codevalanche_agent_loop_write",
  "codevalanche_external_agent",
  "codevalanche_desktop_text_chat",
  "codevalanche_assistant",
  "project_assistant",
  "spec_assistant",
]))

export const AiUsageStatusSchema = z.enum([
  "complete",
  "partial_aborted",
  "cache_hit",
  "estimated",
  "unavailable",
  "failed",
])

export const AiUsageSourceSchema = z.enum([
  "provider_reported",
  "worker_reported",
  "cache",
  "estimated_local",
  "unavailable",
  "none",
])

export const AiBillableStatusSchema = z.enum([
  "billable",
  "non_billable_cache",
  "unknown",
  "failed_no_charge",
])

export const AiTokenCompletenessSchema = z.enum([
  "complete",
  "total_only",
  "partial",
  "none",
])

export const AiProviderSchema = acceptRenamedAiUsageIdentifier(z.enum([
  "openai",
  "gemini",
  "anthropic",
  "grok",
  "zai",
  "zai-plan",
  "moonshot",
  "meta",
  "deepseek",
  "codex",
  "anthropic-cli",
  "creator-local",
  "lmstudio",
  "openai-compatible-local",
  "openai-compatible-cloud",
  "mock",
  "unknown",
]))

/**
 * COMPILE-TIME WELD: this runtime enum and the `AiProvider` type must name the
 * SAME set, in both directions.
 *
 * They are two hand-written lists of the same population in two files, and
 * nothing tied them together. That is not theoretical: `deepseek` was added to
 * `AiProvider` and to the text-model register while this enum still lacked it,
 * and because `AiProviderSchema` is the RUNTIME validator every usage row is
 * parsed through (`schemasRuntime.ts` line ~357, and `reconcile.ts` via
 * `safeParse`), the consequence was not a type error anywhere — it was DeepSeek
 * usage rows being rejected at ledger-write time. A provider whose generations
 * are billed and whose usage silently fails validation is the worst arm of the
 * absent-usage problem: not "unknown", but "dropped".
 *
 * Both directions are asserted because each catches a different mistake: A
 * catches an enum member that is not a real provider, B catches a provider the
 * enum forgot — which is the one that actually happened.
 */
type _AiProviderSchemaIsNotWider = Exclude<z.infer<typeof AiProviderSchema>, AiProvider> extends never
  ? true
  : ["enum has a member that is not an AiProvider", Exclude<z.infer<typeof AiProviderSchema>, AiProvider>]
type _AiProviderSchemaIsNotNarrower = Exclude<AiProvider, z.infer<typeof AiProviderSchema>> extends never
  ? true
  : ["AiProvider has a member the enum forgot", Exclude<AiProvider, z.infer<typeof AiProviderSchema>>]
const _aiProviderSchemaMatchesUnion: [_AiProviderSchemaIsNotWider, _AiProviderSchemaIsNotNarrower] = [true, true]
void _aiProviderSchemaMatchesUnion

export const AiUsageOrchestrationLineageV1Schema = z.object({
  version: z.literal(1),
  treeId: orchestrationTreeId,
  rootNodeId: orchestrationNodeId,
  orchestrationNodeId: orchestrationNodeId,
  rootRunId: nonEmptyString.nullable(),
}).strict()

export const AiUsageEventContextSchema = z.object({
  workspaceId: nonEmptyString.optional(),
  workspaceNameSnapshot: nonEmptyString.optional(),
  projectId: nonEmptyString.optional(),
  projectNameSnapshot: nonEmptyString.optional(),
  specId: nonEmptyString.optional(),
  conversationId: nonEmptyString.optional(),
  messageId: nonEmptyString.optional(),
  runId: nonEmptyString.optional(),
  turnId: nonEmptyString.optional(),
  invocationIndex: nonNegativeInteger,
  snapshotId: nonEmptyString.optional(),
  orchestrationLineage: AiUsageOrchestrationLineageV1Schema.optional(),
}).strict()

export const AiUsageLedgerSchemaVersionSchema = z.union([
  z.literal(AI_USAGE_LEDGER_LEGACY_SCHEMA_VERSION),
  z.literal(AI_USAGE_LEDGER_SCHEMA_VERSION),
])

export const AiProviderSessionStorageTelemetrySchema = z.object({
  version: acceptRenamedAiUsageIdentifier(z.literal("codevalanche-provider-session-storage/v1")),
  status: z.enum(["not_applicable", "available", "unavailable"]),
  reason: nullableReasonCode,
  fileCount: nullableSafeNonNegativeInteger,
  totalBytes: nullableSafeNonNegativeInteger,
  maxFileBytes: nullableSafeNonNegativeInteger,
  promptStorageAmplificationMilli: nullableSafeNonNegativeInteger,
  inspectionDurationMs: nullableSafeNonNegativeInteger,
}).strict().superRefine((value, context) => {
  const metrics = [value.fileCount, value.totalBytes, value.maxFileBytes,
    value.promptStorageAmplificationMilli, value.inspectionDurationMs]
  if (value.status === "available") {
    if (value.reason !== null || value.fileCount !== 1 || value.totalBytes === null || value.totalBytes < 1 ||
      value.maxFileBytes !== value.totalBytes || value.promptStorageAmplificationMilli === null ||
      value.promptStorageAmplificationMilli < 1 || value.inspectionDurationMs === null) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "provider_session_storage_available_shape" })
    }
    return
  }
  if (metrics.some((metric) => metric !== null)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "provider_session_storage_nonavailable_metrics" })
  }
  if ((value.status === "unavailable") !== (value.reason !== null)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "provider_session_storage_reason" })
  }
})

export const AiProviderSessionTelemetrySchema = z.object({
  version: acceptRenamedAiUsageIdentifier(z.literal("codevalanche-provider-session-telemetry/v1")),
  provider: z.literal("anthropic-cli"),
  providerExecutableSha256: nullableSha256Digest.optional(),
  sessionMode: z.enum(["stateless", "create", "fork"]),
  outcome: z.enum(["stateless", "open", "provider_terminal", "committed", "aborted", "conflict", "failed"]),
  sessionAttempted: z.boolean(),
  bypassReason: nullableReasonCode,
  logicalSessionHash: nullableTruncatedDigest,
  turnHash: nullableTruncatedDigest,
  attemptHash: nullableTruncatedDigest,
  baseHeadHash: nullableTruncatedDigest,
  candidateHash: nullableTruncatedDigest,
  fullPromptBytes: nullableNonNegativeInteger,
  actualProviderPromptBytes: nullableNonNegativeInteger,
  deltaUsed: z.boolean().nullable(),
  providerProcessSpawnMs: nullableNonNegativeInteger,
  providerDurationMs: nullableNonNegativeInteger,
  providerApiDurationMs: nullableNonNegativeInteger,
  providerTtftMs: nullableNonNegativeInteger,
  providerTtftStreamMs: nullableNonNegativeInteger,
  providerTimeToRequestMs: nullableNonNegativeInteger,
  providerTimeToRequestFromSpawnMs: nullableNonNegativeInteger,
  providerNumTurns: nullableNonNegativeInteger,
  providerAttemptCount: nullableNonNegativeInteger,
  inputTokens: nullableNonNegativeInteger,
  cacheReadTokens: nullableNonNegativeInteger,
  cacheWriteTokens: nullableNonNegativeInteger,
  outputTokens: nullableNonNegativeInteger,
  reasoningTokens: nullableNonNegativeInteger,
  storage: AiProviderSessionStorageTelemetrySchema,
}).strict().superRefine((value, context) => {
  if (value.sessionMode !== "stateless" && !value.sessionAttempted) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "provider_session_attempt_shape" })
  }
  if (value.storage.status !== "not_applicable" &&
    (value.sessionMode === "stateless" || !value.sessionAttempted)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "provider_session_storage_scope" })
  }
})

export const AiProviderExecutionTelemetrySchema = z.object({
  version: acceptRenamedAiUsageIdentifier(z.literal("codevalanche-provider-execution-telemetry/v1")),
  provider: z.enum(["anthropic-cli", "grok"]),
  selectedModelId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/),
  executedModelId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/),
  executedReasoningEffort: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).nullable(),
  evidenceBasis: z.literal("provider_terminal_diagnostics"),
}).strict()

/**
 * The provider's own notional figure. Deliberately NOT named like a cost field:
 * it is a claim about a metered API Codevalanche did not bill through, attached to a
 * turn that spent nothing. `notionalBecause` excludes `metered_api` at the type
 * level; `AiUsageEventSchema` additionally pins it to the row's own basis.
 */
export const AiUsageEffectiveTreatmentV1Schema = z.object({
  version: acceptRenamedAiUsageIdentifier(z.literal("codevalanche-effective-treatment/v1")),
  leanContextEnabled: z.boolean(),
  sessionTransactionsEnabled: z.boolean(),
  deltaPromptEnabled: z.boolean(),
}).strict()

export const AiUsageRunSealIntentBindingV1Schema = z.object({
  version: acceptRenamedAiUsageIdentifier(z.literal("codevalanche-run-usage-seal-intent/v1")),
  tenantId: nonEmptyString,
  userId: nonEmptyString,
  workspaceId: nonEmptyString,
  requestScopeId,
  conversationId: nonEmptyString,
  runId: nonEmptyString,
  driverRunId: nonEmptyString,
  requestHash: sha256Digest,
  runHash: sha256Digest,
  generation: z.number().int().positive(),
  expectedCount: nonNegativeInteger,
  expectedKeySetDigest: sha256Digest,
}).strict()

export const AiUsageRequestScopeV1Schema = z.object({
  version: acceptRenamedAiUsageIdentifier(z.literal("codevalanche-ai-usage-request-scope/v1")),
  id: requestScopeId,
  tenantId: nonEmptyString,
  userId: nonEmptyString,
  workspaceId: nonEmptyString,
  conversationId: nonEmptyString,
}).strict()

export const AiUsageInvocationIntentSchema = z.object({
  schemaVersion: z.literal(AI_USAGE_LEDGER_SCHEMA_VERSION),
  id: invocationIntentId,
  idempotencyKey: nonEmptyString,
  eventType: z.literal("usage_invocation_intent"),
  createdAt: z.string().datetime(),
  tenantId: nonEmptyString,
  userId: nonEmptyString,
  workspaceId: nonEmptyString,
  requestScopeId,
  conversationId: nonEmptyString,
  runId: nonEmptyString.nullable(),
  turnId: nonEmptyString.nullable(),
  phase: z.enum(["preflight", "main"]),
  invocationIndex: nonNegativeInteger,
  generation: z.number().int().positive(),
}).strict()

export const AiUsageRunSealSchema = AiUsageRunSealIntentBindingV1Schema.extend({
  schemaVersion: z.literal(AI_USAGE_LEDGER_SCHEMA_VERSION),
  id: z.string().regex(/^aius_[0-9a-f-]{36}$/),
  idempotencyKey: nonEmptyString,
  eventType: z.literal("run_usage_sealed"),
  createdAt: z.string().datetime(),
  canonicalWatermark: nonEmptyString,
  sealAttempt: z.number().int().positive(),
  persistedCount: nonNegativeInteger,
  persistedKeySetDigest: sha256Digest,
  appendHighWatermark: nonEmptyString.max(256),
  state: z.enum(["complete", "degraded"]),
  sealedAt: z.string().datetime(),
}).strict()

export const AiUsageEventMetadataSchema = z.object({
  recorderVersion: nonEmptyString.optional(),
  failureReason: nonEmptyString.optional(),
  partialOutput: z.boolean().optional(),
  interruptionAborted: z.boolean().optional(),
  cacheKeyHash: nonEmptyString.optional(),
  requestIdAnchor: nonEmptyString.optional(),
  promptVersion: nonEmptyString.optional(),
  systemPromptHash: nonEmptyString.optional(),
  payloadHashAlgorithm: z.enum(["hmac-sha256-v1", "sha256-v1"]).optional(),
  optimizationTier: z.enum(["0", "1", "2", "3"]).optional(),
  identitySource: z.enum(["session_context", "tenant_context", "local_dev_fallback", "orphan"]).optional(),
  orphanIdentity: z.boolean().optional(),
  legacyImport: z.boolean().optional(),
  importedAt: z.string().datetime().optional(),
  legacyUsageSource: z.enum(["provider", "unavailable", "cache"]).optional(),
  effectiveTreatment: AiUsageEffectiveTreatmentV1Schema.optional(),
  providerSession: AiProviderSessionTelemetrySchema.optional(),
  providerExecution: AiProviderExecutionTelemetrySchema.optional(),
  invocationIntentId: invocationIntentId.optional(),
  requestScopeId: requestScopeId.optional(),
  spendReservationId: z.string().regex(
    /^aisr_[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  ).optional(),
  physicalAttemptOrdinal: safePositiveInteger.optional(),
  reservedTokenCount: safeNonNegativeInteger.optional(),
  spendAccountingBasis: z.enum(["provider_exact", "conservative_bound"]).optional(),
  profileSkillIds: z.array(
    z.string().trim().toLowerCase().min(1).max(64)
      .regex(/^[a-z0-9][a-z0-9._-]*$/)
      .refine((value) => !value.includes("..")),
  ).max(32).optional(),
}).strict().superRefine((metadata, context) => {
  const reservationFields = [
    metadata.spendReservationId,
    metadata.physicalAttemptOrdinal,
    metadata.reservedTokenCount,
    metadata.spendAccountingBasis,
  ]
  const present = reservationFields.filter((value) => value !== undefined).length
  if (present !== 0 && present !== reservationFields.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Spend reservation metadata must be complete for one physical attempt.",
    })
  }
})

const AiUsageEventCoreSchema = z.object({
  schemaVersion: AiUsageLedgerSchemaVersionSchema,
  id: nonEmptyString,
  idempotencyKey: nonEmptyString,
  eventType: z.literal("usage"),
  createdAt: z.string().datetime(),
  tenantId: nonEmptyString,
  userId: nonEmptyString,
  surface: AiUsageSurfaceSchema,
  provider: AiProviderSchema,
  modelId: persistedAiUsageModelId,
  providerRequestId: nonEmptyString.nullable().optional(),
  usageStatus: AiUsageStatusSchema,
  usageSource: AiUsageSourceSchema,
  billableStatus: AiBillableStatusSchema,
  tokenCompleteness: AiTokenCompletenessSchema,
  inputTokens: nonNegativeInteger,
  outputTokens: nonNegativeInteger,
  totalTokens: nonNegativeInteger,
  cachedInputTokens: nonNegativeInteger.nullable(),
  cacheCreationInputTokens: nonNegativeInteger.nullable().optional(),
  reasoningOutputTokens: nonNegativeInteger.nullable(),
  imageUnits: nonNegativeInteger,
  documentPages: nonNegativeInteger,
  context: AiUsageEventContextSchema,
  durationMs: nonNegativeInteger.nullable().optional(),
  metadata: AiUsageEventMetadataSchema.optional(),
}).strict().superRefine((event, ctx) => {
  if (
    event.schemaVersion === AI_USAGE_LEDGER_LEGACY_SCHEMA_VERSION &&
    event.context.orchestrationLineage !== undefined
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Legacy AI usage events cannot contain orchestration lineage.",
      path: ["context", "orchestrationLineage"],
    })
  }
  if (
    event.schemaVersion === AI_USAGE_LEDGER_LEGACY_SCHEMA_VERSION &&
    event.metadata?.spendReservationId !== undefined
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Legacy AI usage events cannot contain spend reservation accounting metadata.",
      path: ["metadata", "spendReservationId"],
    })
  }
  if (
    event.schemaVersion === AI_USAGE_LEDGER_LEGACY_SCHEMA_VERSION &&
    event.metadata?.providerExecution !== undefined
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Legacy AI usage events cannot contain provider execution telemetry.",
      path: ["metadata", "providerExecution"],
    })
  }

  if (event.usageStatus === "cache_hit") {
    if (event.billableStatus !== "non_billable_cache") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "cache_hit usage must be marked non_billable_cache.",
        path: ["billableStatus"],
      })
    }
  }

})

export const AiUsageEventSchema = z.preprocess(stripRetiredCostFields, AiUsageEventCoreSchema)

export const AiUsageEventWriteSchema = AiUsageEventSchema

function stripRetiredCostFields(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  const {
    estimatedCostMicrosUsd: _estimatedCostMicrosUsd,
    dollarCostBasis: _dollarCostBasis,
    pricingSnapshot: _pricingSnapshot,
    metadata,
    ...event
  } = value as Record<string, unknown>
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return event
  const {
    providerNotionalCostClaim: _providerNotionalCostClaim,
    reservedCostMicrosUsd: _reservedCostMicrosUsd,
    ...safeMetadata
  } = metadata as Record<string, unknown>
  return { ...event, metadata: safeMetadata }
}

export const AiUsageCorrectionEventPatchSchema = z.object({
  context: AiUsageEventContextSchema.partial().optional(),
  metadata: z.object({
    failureReason: nonEmptyString.optional(),
    cacheKeyHash: nonEmptyString.optional(),
  }).strict().optional(),
}).strict()

export const AiUsageCorrectionEventSchema = z.object({
  schemaVersion: AiUsageLedgerSchemaVersionSchema,
  id: nonEmptyString,
  eventType: z.literal("correction"),
  createdAt: z.string().datetime(),
  tenantId: nonEmptyString,
  correctsEventId: nonEmptyString,
  reason: z.enum(["token_fix", "context_link", "manual_audit"]),
  deltaInputTokens: z.number().int(),
  deltaOutputTokens: z.number().int(),
  deltaTotalTokens: z.number().int(),
  correctionPatch: AiUsageCorrectionEventPatchSchema.optional(),
  note: z.string().max(500).optional(),
}).strip().superRefine((event, ctx) => {
  if (
    event.schemaVersion === AI_USAGE_LEDGER_LEGACY_SCHEMA_VERSION &&
    event.correctionPatch?.context?.orchestrationLineage !== undefined
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Legacy AI usage corrections cannot contain orchestration lineage.",
      path: ["correctionPatch", "context", "orchestrationLineage"],
    })
  }
})

export type {
  AiBillableStatus,
  AiProvider,
  AiProviderExecutionTelemetry,
  AiProviderSessionStorageTelemetry,
  AiProviderSessionTelemetry,
  AiUsageEffectiveTreatmentV1,
  AiUsageInvocationIntent,
  AiUsageLedgerSchemaVersion,
  AiUsageOrchestrationLineageV1,
  AiTokenCompleteness,
  AiUsageCorrectionEvent,
  AiUsageEvent,
  AiUsageEventContext,
  AiUsageEventMetadata,
  AiUsageRequestScopeV1,
  AiUsageRunSeal,
  AiUsageRunSealIntentBindingV1,
  AiUsageSource,
  AiUsageStatus,
  AiUsageSurface,
} from "./types.ts"
