import { AUTOMATION_NAME_SCALARS, AUTOMATION_DESCRIPTION_SCALARS } from "../generated/contracts/wire-constants/wire-constants.ts"
import { createNativeDeliveryProjector } from "./codevalancheDesktopAutomationNativeProjection.ts"
import { pruneAutomationOccurrenceNotes, recordAutomationOccurrenceNote } from "./automations/server/index.ts"
import { createCodevalancheDesktopAutomationSuccessEvidence } from "./codevalancheDesktopAutomationSuccessEvidence.ts"
import { nativeDefinitionEntriesUpdater, pruneDeletedNativeDefinitionEntries, type CodevalancheDesktopAutomationNativeDefinitionRecord } from "./automations/server/index.ts"
import { withAutomationWorkspaceBarrier } from "./automations/server/index.ts"
import { observeAutomationEvidence } from "./codevalancheDesktopAutomationEvidenceDiagnostics.ts"
import { buildCodevalancheDesktopAutomationDeliveryAuthorityProjection, codevalancheDesktopAutomationWorkspaceRootDigest } from "./codevalancheDesktopAutomationDeliveryClient.ts"
import { createAutomationDefinitionCache } from "./automations/server/index.ts"
import { createHash, randomUUID } from "node:crypto"
import { createCodevalancheHarnessDefaultNativePermission, normalizeCodevalancheNativePermission, type CodevalancheNativePermission } from "../ai/codevalancheNativePermission.ts"
import { hasCodevalancheDesktopAutomationPermission } from "./automations/codevalancheDesktopAutomationPermission.ts"
import { assertClaudeCliSelectedModelId } from "./claudeCliInvocationIdentity.ts"

import { z } from "zod"

import { findCodevalancheModelIdMentions, findCodevalancheModelIdValues } from "../ai/codevalancheModelIdMentions.ts"
import { createBoundedJsonLedger } from "../codevalanche/workspace/workspaceLedger.ts"
import { CodevalancheWorkspaceAgentLoopModelRoutingSchema } from "../codevalanche/workspace/schemas/agent-loop.ts"
import type {
  CodevalancheDesktopAutomationDeliveryProjectionEvent,
} from "./codevalancheDesktopAutomationDeliveryContract.ts"
import {
  clampCodevalancheDesktopAutomationCooldownPolicy,
  clampCodevalancheDesktopAutomationRetryPolicy,
  CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_COOLDOWN_POLICY,
  CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_RETRY_POLICY,
  CodevalancheDesktopAutomationError,
  isScheduleTrigger,
  normalizeAutomationSlug,
  normalizeCodevalancheDesktopAutomationMisfirePolicy,
  type CodevalancheDesktopAutomation,
  type CodevalancheDesktopAutomationCooldownPolicy,
  type CodevalancheDesktopAutomationKind,
  type CodevalancheDesktopAutomationMisfirePolicy,
  type CodevalancheDesktopAutomationRetryPolicy,
  type CodevalancheDesktopAutomationRun,
  type CodevalancheDesktopAutomationRunDefinition,
  type CodevalancheDesktopAutomationTrigger,
} from "./codevalancheDesktopAutomationTypes.ts"
import type { CodevalancheDesktopAutomationNativeDefinitionReferencesReader } from "./codevalancheDesktopAutomationDeliveryClient.ts"

const AUTOMATION_DEFINITIONS_MAX = 100
const AUTOMATION_RUNS_MAX = 120
const AUTOMATION_NATIVE_PROJECTION_RECEIPTS_MAX = 1_024
const AUTOMATION_NATIVE_DEFINITIONS_MAX = 1_024

// Reject out-of-range wall times at the boundary: the schedule parser would
// otherwise silently reinterpret a persisted "99:99" as its 09:00 fallback,
// and the user would get a different schedule than the one they saved.
const scheduleTimeSchema = z.string()
  .regex(/^\d{1,2}(:\d{2})?$/)
  .refine((value) => {
    const [hourPart, minutePart] = value.split(":")
    const hour = Number(hourPart)
    const minute = Number(minutePart ?? "0")
    return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59
  }, "invalid_schedule_time")

const automationTriggerSchema = z.union([
  z.object({ type: z.literal("manual") }),
  z.object({
    type: z.literal("schedule"),
    preset: z.enum(["hourly", "daily", "weekdays", "weekly"]),
    time: scheduleTimeSchema.optional(),
    weekday: z.number().int().min(1).max(7).optional(),
  }),
])

// Bounded on the way in, so a hand-edited or older ledger cannot install an
// unbounded retry loop by writing a large attempt budget or a tiny delay.
const automationRetryPolicySchema = z.object({
  strategy: z.enum(["none", "fixed", "exponential"]),
  maxAttempts: z.number(),
  baseDelayMs: z.number(),
  maxDelayMs: z.number(),
  retryCanceled: z.boolean().optional(),
})
  .transform((value) => clampCodevalancheDesktopAutomationRetryPolicy(value))

const automationCooldownSchema = z.object({
  enabled: z.boolean(),
  afterConsecutiveFailures: z.number(),
  cooldownMs: z.number(),
})
  .transform((value) => clampCodevalancheDesktopAutomationCooldownPolicy(value))

// Old definitions and ledger entries share one fallback. Each delivery
// policy must have its own spelling on disk, including after a schema update.
const misfirePolicyWithDefault = z.enum({
  skip: "skip",
  run_once: "run_once",
} satisfies { [Policy in CodevalancheDesktopAutomationMisfirePolicy]: Policy }).prefault("run_once")
const automationPermissionSchema = z.custom<CodevalancheNativePermission>((value) => normalizeCodevalancheNativePermission(value) !== null).nullable().optional()

const automationSchema = z.object({
  nativePermission: automationPermissionSchema,
  kind: z.enum(["agent", "thread_retention"]).prefault("agent"),
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1).max(AUTOMATION_NAME_SCALARS),
  description: z.string().max(AUTOMATION_DESCRIPTION_SCALARS),
  instructions: z.string().min(1),
  workspaceId: z.string().min(1),
  workspaceRoot: z.string().min(1),
  executionLocality: z.literal("local"),
  runMode: z.enum(["worktree", "local"]),
  trigger: automationTriggerSchema,
  modelId: z.string().min(1),
  // Legacy rows parse, but the executor fails them closed until the user
  // explicitly rebinds all three native-selection coordinates.
  connectionId: z.string().min(1).nullable().prefault(null),
  harnessId: z.string().min(1).nullable().prefault(null),
  reasoningEffort: z.string().min(1).nullable().prefault(null),
  enabled: z.boolean(),
  // Automations written before retry/revision existed keep working: they are
  // revision 1 with retries off, which is exactly what they did.
  retryPolicy: automationRetryPolicySchema.prefault(CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_RETRY_POLICY),
  // A missed slot runs once when the app is back (a person who set a schedule
  // wants it to happen); `skip` stays available as an explicit choice.
  misfirePolicy: misfirePolicyWithDefault,
  cooldown: automationCooldownSchema.prefault(CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_COOLDOWN_POLICY),
  revision: z.number().int().min(1).prefault(1),
  memoryRef: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
})
  // V7: an agent automation saved before permission modes, for an agent that
  // has them, runs on the CLI's own mode (no flag), as a new one does when
  // nothing is picked (the Rust ledger reads it the same way).
  .transform(row => row.kind === "agent" && !row.nativePermission
    ? { ...row, nativePermission: createCodevalancheHarnessDefaultNativePermission(row.harnessId) ?? row.nativePermission }
    : row)

const automationFindingSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  severity: z.enum(["high", "medium", "low", "info"]),
  path: z.string().optional(),
  detail: z.string().optional(),
})

const automationRetentionUndoReceiptSchema = z.object({
  expiresAt: z.string().datetime({ offset: true }),
  archived: z.array(z.object({
    threadId: z.string().min(1),
    updatedAt: z.string().datetime({ offset: true }),
  })),
})

const automationRunDefinitionSchema = z.object({
  nativePermission: automationPermissionSchema,
  kind: z.enum(["agent", "thread_retention"]).prefault("agent"),
  automationId: z.string().min(1),
  revision: z.number().int().min(1),
  digest: z.string().min(1),
  name: z.string().min(1),
  instructions: z.string().min(1),
  modelId: z.string().min(1),
  connectionId: z.string().min(1).nullable().optional(),
  harnessId: z.string().min(1).nullable().optional(),
  reasoningEffort: z.string().min(1).nullable().optional(),
  runMode: z.enum(["worktree", "local"]),
  trigger: automationTriggerSchema,
  retryPolicy: automationRetryPolicySchema,
  misfirePolicy: misfirePolicyWithDefault,
})

const automationNativeAuthorityIdentitySchema = z.object({
  authorityId: z.string().min(1).max(256),
})

const automationNativeDeliveryIdentitySchema = z.object({
  deliveryId: z.string().min(1).max(256),
})

const automationNativeRootIdentitySchema = z.object({
  rootOccurrenceId: z.string().min(1).max(512),
})

const automationNativeProjectionIdentitySchema = z.object({
  projectionId: z.string().min(1).max(256),
})

interface CodevalancheDesktopAutomationNativeProjectionReceipt {
  readonly projectionId: string
  readonly authorityId: string
  readonly deliveryId: string | null
  readonly runId: string | null
}

const automationNativeProjectionReceiptSchema = z.object({
  projectionId: z.string().min(1).max(256),
  authorityId: z.string().min(1).max(256),
  deliveryId: z.string().min(1).max(256).nullable(),
  runId: z.string().min(1).max(256).nullable(),
})

const automationNativeDefinitionRecordSchema = z.object({
  nativeStoreId: z.string().regex(/^[0-9a-f]{24}$/).optional(),
  authorityId: z.string().min(1).max(256),
  definitionFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  definition: automationRunDefinitionSchema,
})

const automationRunSchema = z.object({
  runId: z.string().min(1),
  automationId: z.string().min(1),
  conversationId: z.string().optional(),
  triggerFired: z.enum(["manual", "schedule", "catch_up", "retry"]),
  startedAt: z.string().min(1),
  finishedAt: z.string().optional(),
  outcome: z.enum([
    "running",
    "success",
    "waiting_review",
    "failed",
    "canceled",
    "no_findings",
    "skipped",
  ]),
  skipReason: z.enum([
    "computer_asleep",
    "previous_run_running",
    "another_automation_running",
    "app_closed",
    "cooldown_active",
  ]).optional(),
  mode: z.enum(["worktree", "local"]),
  worktreePath: z.string().optional(),
  findings: z.array(automationFindingSchema),
  changedPaths: z.array(z.string()),
  scheduledFor: z.string().optional(),
  interruptedByRestart: z.boolean().optional(),
  admissionState: z.enum(["pending", "admitted"]).optional(),
  cancelRequestedAt: z.string().optional(),
  canceledAt: z.string().optional(),
  cancelEscalated: z.boolean().optional(),
  definition: automationRunDefinitionSchema.optional(),
  attempt: z.number().int().min(1).optional(),
  rootRunId: z.string().optional(),
  retryOfRunId: z.string().optional(),
  retryScheduledFor: z.string().optional(),
  retryAttemptsExhausted: z.boolean().optional(),
  manualRetry: z.boolean().optional(),
  agentRunId: z.string().optional(),
  summary: z.string().optional(),
  deliveryResolution: z.enum(["source_succeeded", "source_waiting_review"]).optional(),
  error: z.string().max(2_000).optional(),
  pendingDiffApprovalId: z.string().optional(),
  retentionUndoReceipt: automationRetentionUndoReceiptSchema.optional(),
  nativeAuthority: automationNativeAuthorityIdentitySchema.optional(),
  nativeDelivery: automationNativeDeliveryIdentitySchema.optional(),
  nativeRoot: automationNativeRootIdentitySchema.optional(),
  nativeProjections: z.array(automationNativeProjectionIdentitySchema).max(64).optional(),
  resolvedModelId: z.string().min(1).optional(),
  // Reuses the SAME schema the interactive agent loop's own run record
  // validates against (lib/codevalanche/workspace/schemas/agent-loop.ts): one
  // source of truth for the decision-card trail shape, so a new routing
  // reason never has to be taught to two schemas.
  modelRouting: CodevalancheWorkspaceAgentLoopModelRoutingSchema.optional(),
})

// Definitions never silently evict: losing an automation because a new one was
// created is data loss, so the ledger fails closed at the cap instead.
export const codevalancheDesktopAutomationSuccessEvidence = createCodevalancheDesktopAutomationSuccessEvidence(automationRunSchema as z.ZodType<CodevalancheDesktopAutomationRun>)

const automationsLedger = createBoundedJsonLedger<CodevalancheDesktopAutomation>({
  relativePath: "automations/automations.json",
  entrySchema: automationSchema as z.ZodType<CodevalancheDesktopAutomation>,
  document: { schema: z.array(automationSchema) as z.ZodType<CodevalancheDesktopAutomation[]>, getEntries: entries => entries, build: input => input.entries },
  max: AUTOMATION_DEFINITIONS_MAX,
  dedupKey: (automation) => automation.id,
  retainEntries: (entries, max) => {
    if (entries.length > max) {
      throw new CodevalancheDesktopAutomationError("limit_reached", String(max))
    }
    return entries
  },
})

// Run history is bounded like the other workspace ledgers: newest first, the
// tail beyond the cap is evicted. `dedupKey: runId` makes recording a finish an
// append of the same runId that replaces the in-flight row.
const automationRunsLedger = createBoundedJsonLedger<CodevalancheDesktopAutomationRun>({
  relativePath: "automations/runs.json",
  entrySchema: automationRunSchema as z.ZodType<CodevalancheDesktopAutomationRun>,
  max: AUTOMATION_RUNS_MAX,
  sortKey: (run) => run.startedAt,
  dedupKey: (run) => run.runId,
})

const automationDefinitionCache = createAutomationDefinitionCache(automationNativeDefinitionRecordSchema as z.ZodType<CodevalancheDesktopAutomationNativeDefinitionRecord>, AUTOMATION_NATIVE_DEFINITIONS_MAX)

// Context-free events (notably occurrence_skipped) still need a durable receipt
// before the native outbox can be acknowledged. This ledger stores identities
// only; it does not recreate scheduling policy or synthesize run history.
const automationNativeProjectionReceiptsLedger =
  createBoundedJsonLedger<CodevalancheDesktopAutomationNativeProjectionReceipt>({
    relativePath: "automations/native-projections.json",
    entrySchema: automationNativeProjectionReceiptSchema as z.ZodType<CodevalancheDesktopAutomationNativeProjectionReceipt>,
    max: AUTOMATION_NATIVE_PROJECTION_RECEIPTS_MAX,
    dedupKey: (receipt) => receipt.projectionId,
  })

/**
 * Every model id a run row's decision-card trail names, other than the single
 * model that row says actually ran.
 *
 * The automations runtime invokes exactly ONE hosted harness per run: the
 * executor dispatches one `modelId`, and the control plane exposes no channel
 * for a fallback chain. So a trail that names any other model is
 * advertising behaviour this surface is structurally incapable of performing.
 * That is a false receipt, and a false receipt is worse than no receipt because
 * it is believed.
 *
 * Two readings, unioned, because each is blind where the other sees.
 *
 * The FIELD reading covers the three fields whose whole purpose is to name a
 * model — `fallbackChain`, `attempts[].modelId`, `executedModelId`. Anything in
 * them that is not the invoked model is an over-claim whether or not this
 * runtime recognises it as a routable id, so a garbled or not-yet-catalogued
 * value still fails closed instead of slipping past as "not a model id".
 *
 * The OPEN reading names no field at all: `findCodevalancheModelIdValues` walks the
 * whole card to any depth and asks the production provider resolver and the
 * routing catalog which of the values it found are model ids. A field added to
 * `CodevalancheWorkspaceAgentLoopModelRoutingSchema` next quarter is audited the day
 * it lands, with no edit here — which the field reading alone could never do.
 *
 * What this does NOT judge is prose. `explanation` is free text, and a card is
 * allowed to name a model in prose in order to DISCLAIM it — the engine's
 * `configured_default_unavailable` branch says "configured default X
 * unavailable in the gated pool" about a model it did not pick, which is
 * honesty, not an over-claim. Distinguishing a promise from a disclaimer needs
 * the routing decision itself, which is gone by the time a row reaches this
 * door, so prose is audited where that decision still exists: at the projection
 * boundary in the automations runner.
 */
/**
 * The spelling production itself reads out of a model id, asked of production
 * rather than reimplemented here.
 *
 * The overclaim comparison below is between two sides that were not normalized
 * the same way: the CLAIM side arrives through `findCodevalancheModelIdValues`, which
 * folds compatibility spellings (NFKC), strips the zero-width characters a
 * promise can hide behind, trims and lowercases; the TRUTH side was compared raw
 * apart from `trim().toLowerCase()`. So a run whose `resolvedModelId` carried a
 * zero-width space, with a card HONESTLY naming that same model, failed to match
 * itself and the whole write was refused — a false accusation of over-claiming
 * against a truthful card.
 *
 * Normalizing the truth side to fix that would be the WRONG repair: it makes a
 * dirty `resolvedModelId` acceptable, when a truth value nobody can read is
 * precisely the thing that must never be recorded. So the truth side is cleaned
 * AT ITS SOURCE instead — a write may not INTRODUCE a `resolvedModelId` that is
 * not already in its own canonical spelling — and the comparison stays strict.
 * Both sides are then on the same plane by construction, not by widening.
 *
 * WHY THIS DOES NOT REIMPLEMENT THE NORMALIZER. The set of invisible characters
 * lives in `lib/ai/codevalancheModelIdMentions.ts` and is pinned there by code point,
 * because a lint pass once widened it and broke exactly this seam. A second copy
 * here would be a second thing to widen, and a check that re-derives from a hand
 * copy of what it guards is not a check. `findCodevalancheModelIdMentions` with the
 * value as its OWN register always reports the whole value back in production's
 * normalized spelling — the register pass matches the value verbatim and shadows
 * everything shorter inside it — so this IS that normalizer, observed through an
 * exported door, and it cannot drift from it.
 *
 * Deliberately independent of whether the id ROUTES anywhere: a local GGUF id or
 * a model catalogued tomorrow is canonical if it is spelled canonically. Judging
 * routability here would refuse honest local-model runs.
 */
function canonicalCodevalancheDesktopAutomationResolvedModelId(value: string): string {
  return findCodevalancheModelIdMentions({ value, register: [value] })[0] ?? ""
}

function isCanonicalCodevalancheDesktopAutomationResolvedModelId(value: string): boolean {
  // A model id is an IDENTIFIER, never a sentence. `findCodevalancheModelIdMentions`
  // is deliberately willing to read prose, so it round-trips `"<id> next"` as
  // faithfully as it round-trips `"<id>"` — and that string is not an answer to
  // "which model ran?", it is an answer with something else stuck to it. This is
  // production's own rule for the same distinction, written the same way
  // (`findCodevalancheModelIdValues` skips whitespace-bearing strings for exactly
  // this reason); tested first, because a value with a space would otherwise
  // reach the comparison and be reported as the CARD over-claiming.
  if (value.length === 0 || /\s/.test(value)) return false
  return canonicalCodevalancheDesktopAutomationResolvedModelId(value) === value
}

/**
 * Renders a model id so the dirt in it is VISIBLE in the refusal.
 *
 * The whole failure class here is characters that occupy no width, so an error
 * quoting the raw value would print the honest-looking spelling and leave the
 * reader with an inexplicable refusal. Every non-printable-ASCII code point is
 * written as its number. Built character by character on purpose: no character
 * class, so nothing in this file can be widened by a tool that rewrites
 * invisible characters.
 */
function renderCodevalancheDesktopAutomationModelIdForRefusal(value: string): string {
  let rendered = ""
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    rendered += codePoint >= 0x20 && codePoint <= 0x7e
      ? character
      : `\\u{${codePoint.toString(16)}}`
  }
  return rendered
}

function findCodevalancheDesktopAutomationRunTrailOverclaims(
  run: CodevalancheDesktopAutomationRun,
): string[] {
  const routing = run.modelRouting
  if (!routing) return []
  const invocable = (run.resolvedModelId || "").trim().toLowerCase()
  const named = [
    ...routing.fallbackChain,
    ...(routing.attempts || []).map((attempt) => attempt.modelId),
    ...(routing.executedModelId ? [routing.executedModelId] : []),
  ].map((modelId) => modelId.trim().toLowerCase())
  return [...new Set([...named, ...findCodevalancheModelIdValues(routing)])]
    .filter((modelId) => modelId !== invocable)
}

/**
 * The chain-honesty door. Every run-row write in this module goes through
 * `updateAutomationRunsLedger`, and nothing lands until this has passed: the
 * refusal happens BEFORE the atomic write, so an over-claiming trail is never
 * persisted, not merely noticed afterwards.
 *
 * It rejects rather than repairs. Silently trimming an inflated chain would
 * hide the bug that produced it, and this codebase's whole disease is claims
 * that supply their own evidence.
 *
 * Only rows this write actually introduces are judged. A row already on disk
 * (hand-edited, or written by a version that lacked this door) is not made
 * more truthful by refusing every later write — it would only make the
 * automation unable to record, delete or reconcile anything ever again. The
 * side effect worth denying is persisting a NEW false receipt.
 *
 * "Introduces" is measured on the RECEIPT — `resolvedModelId` plus
 * `modelRouting` — not on the whole row, and that is a theorem rather than a
 * convenience: every judgement below is a pure function of those two fields, so
 * a write that carries a receipt byte-identical to the one already persisted for
 * that same runId cannot reach a different verdict than the write that put it
 * there. Judging it again only means a legacy row with an unreadable receipt can
 * never be canceled, reconciled or settled — the ledger bricks itself over a
 * false receipt it is not removing anyway. Change one byte of the receipt and it
 * is judged in full.
 */
function readAutomationRunReceipt(run: CodevalancheDesktopAutomationRun): string {
  return JSON.stringify([run.resolvedModelId ?? null, run.modelRouting ?? null])
}

function refuseUnwalkableAutomationRunTrails(input: {
  existing: readonly CodevalancheDesktopAutomationRun[]
  next: CodevalancheDesktopAutomationRun[]
}): CodevalancheDesktopAutomationRun[] {
  const persistedReceipts = new Map(
    input.existing.map((run) => [run.runId, readAutomationRunReceipt(run)] as const),
  )
  for (const run of input.next) {
    if (persistedReceipts.get(run.runId) === readAutomationRunReceipt(run)) continue
    // Ordered before the comparison on purpose. An unreadable truth value would
    // otherwise be reported as the CARD over-claiming, which names the wrong
    // party: the card is honest and the recorded truth is the defect.
    if (run.resolvedModelId !== undefined
      && !isCanonicalCodevalancheDesktopAutomationResolvedModelId(run.resolvedModelId)) {
      throw new CodevalancheDesktopAutomationError(
        "run_model_id_uncanonical",
        `${run.runId}:${renderCodevalancheDesktopAutomationModelIdForRefusal(run.resolvedModelId)}`,
      )
    }
    const overclaims = findCodevalancheDesktopAutomationRunTrailOverclaims(run)
    if (overclaims.length > 0) {
      throw new CodevalancheDesktopAutomationError(
        "run_trail_unwalkable",
        `${run.runId}:${overclaims.join(",")}`,
      )
    }
  }
  return input.next
}

async function updateAutomationRunsLedger(input: {
  workspaceRoot: string
  updater: (existing: CodevalancheDesktopAutomationRun[]) => CodevalancheDesktopAutomationRun[]
}): Promise<void> {
  await automationRunsLedger.update({
    workspaceRoot: input.workspaceRoot,
    updater: (existing) => refuseUnwalkableAutomationRunTrails({
      existing,
      next: input.updater(existing),
    }),
  })
}

type CodevalancheDesktopAutomationDraft = {
  nativePermission?: CodevalancheNativePermission | null
  kind?: CodevalancheDesktopAutomationKind
  name: string
  description?: string
  instructions: string
  trigger: CodevalancheDesktopAutomationTrigger
  modelId: string
  connectionId?: string | null
  harnessId?: string | null
  reasoningEffort?: string | null
  enabled?: boolean
  runMode?: CodevalancheDesktopAutomation["runMode"]
  retryPolicy?: Partial<CodevalancheDesktopAutomationRetryPolicy>
  misfirePolicy?: CodevalancheDesktopAutomationMisfirePolicy
  cooldown?: Partial<CodevalancheDesktopAutomationCooldownPolicy>
}

export type CodevalancheDesktopAutomationPatch = Partial<
  Pick<
    CodevalancheDesktopAutomation,
    | "name"
    | "description"
    | "instructions"
    | "trigger"
    | "modelId"
    | "connectionId"
    | "harnessId"
    | "reasoningEffort"
    | "nativePermission"
    | "enabled"
    | "runMode"
  >
> & {
  retryPolicy?: Partial<CodevalancheDesktopAutomationRetryPolicy>
  misfirePolicy?: CodevalancheDesktopAutomationMisfirePolicy
  cooldown?: Partial<CodevalancheDesktopAutomationCooldownPolicy>
}

/**
 * The fields a run executes, frozen into its history row. `description` and
 * `enabled` are deliberately absent: renaming a note or pausing an automation
 * does not change the work, so it must not invalidate captured history.
 */
/** An empty or whitespace harness is no choice at all, never an empty string. */
function normalizeAutomationBindingValue(value: string | null | undefined): string | null {
  const normalized = typeof value === "string" ? value.trim() : ""
  return normalized || null
}

function readAutomationDefinitionFields(automation: CodevalancheDesktopAutomation) {
  return {
    ...(automation.nativePermission ? { nativePermission: structuredClone(automation.nativePermission) } : {}),
    kind: automation.kind ?? "agent",
    name: automation.name,
    instructions: automation.instructions,
    modelId: automation.modelId,
    ...(automation.connectionId ? { connectionId: automation.connectionId } : {}),
    ...(automation.harnessId ? { harnessId: automation.harnessId } : {}),
    ...(automation.reasoningEffort ? { reasoningEffort: automation.reasoningEffort } : {}),
    runMode: automation.runMode,
    trigger: automation.trigger,
    retryPolicy: automation.retryPolicy,
    misfirePolicy: automation.misfirePolicy,
  }
}

/**
 * Everything a revision bump must react to. The cooldown is not part of a run's
 * definition — it gates when the automation may run, not what the run does —
 * but changing it does change the automation's behaviour.
 */
function readAutomationBehaviorFields(automation: CodevalancheDesktopAutomation) {
  return { ...readAutomationDefinitionFields(automation), cooldown: automation.cooldown }
}

function computeCodevalancheDesktopAutomationRevisionDigest(
  automation: CodevalancheDesktopAutomation,
): string {
  const behavior = readAutomationBehaviorFields(automation)
  return createHash("sha256")
    .update(JSON.stringify([automation.id, automation.revision, behavior]))
    .digest("hex")
    .slice(0, 32)
}

/**
 * Freezes the automation as it is right now into the shape a run executes and
 * a retry replays. Callers pass this to the runner; the runner never reads the
 * live automation for anything a retry must reproduce.
 */
export function captureCodevalancheDesktopAutomationRunDefinition(
  automation: CodevalancheDesktopAutomation,
): CodevalancheDesktopAutomationRunDefinition {
  return {
    automationId: automation.id,
    revision: automation.revision,
    digest: computeCodevalancheDesktopAutomationRevisionDigest(automation),
    ...readAutomationDefinitionFields(automation),
  }
}

export async function listCodevalancheDesktopAutomations(input: {
  workspaceRoot: string
  workspaceId?: string
}): Promise<CodevalancheDesktopAutomation[]> {
  const rows = await automationsLedger.read(input)
  return rows.map(row => row.kind === "thread_retention" || hasCodevalancheDesktopAutomationPermission(row.harnessId, row.nativePermission)
    ? row : { ...row, enabled: false })
}

export async function getCodevalancheDesktopAutomation(input: {
  workspaceRoot: string
  automationId: string
}): Promise<CodevalancheDesktopAutomation | null> {
  const automations = await listCodevalancheDesktopAutomations({ workspaceRoot: input.workspaceRoot })
  return automations.find((automation) => automation.id === input.automationId) || null
}

export async function createCodevalancheDesktopAutomation(input: {
  workspaceRoot: string
  workspaceId: string
  draft: CodevalancheDesktopAutomationDraft
}): Promise<CodevalancheDesktopAutomation> {
  assertClaudeCliSelectedModelId(input.draft.modelId)
  if (input.draft.kind !== "thread_retention" && input.draft.enabled === true
    && !hasCodevalancheDesktopAutomationPermission(input.draft.harnessId, input.draft.nativePermission)) {
    throw new Error("automation_native_permission_required")
  }
  const now = new Date().toISOString()
  const parsedTrigger = automationTriggerSchema.parse(input.draft.trigger)
  let created: CodevalancheDesktopAutomation | null = null
  await automationsLedger.update({
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.workspaceId,
    updater: (existing) => {
      const automation: CodevalancheDesktopAutomation = {
        kind: input.draft.kind ?? "agent",
        id: `atm_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        slug: resolveUniqueAutomationSlug(input.draft.name, existing),
        name: input.draft.name.trim(),
        description: (input.draft.description || "").trim(),
        instructions: preserveNonEmptyAutomationInstructions(input.draft.instructions),
        workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot,
        executionLocality: "local",
        runMode: input.draft.runMode || "local",
        trigger: parsedTrigger,
        modelId: input.draft.modelId.trim(),
        connectionId: normalizeAutomationBindingValue(input.draft.connectionId),
        harnessId: normalizeAutomationBindingValue(input.draft.harnessId),
        reasoningEffort: normalizeAutomationBindingValue(input.draft.reasoningEffort),
        nativePermission: normalizeCodevalancheNativePermission(input.draft.nativePermission, input.draft.harnessId),
        enabled: input.draft.enabled !== false && (input.draft.kind === "thread_retention" || hasCodevalancheDesktopAutomationPermission(input.draft.harnessId, input.draft.nativePermission)),
        retryPolicy: clampCodevalancheDesktopAutomationRetryPolicy(input.draft.retryPolicy),
        misfirePolicy: normalizeCodevalancheDesktopAutomationMisfirePolicy(input.draft.misfirePolicy),
        cooldown: clampCodevalancheDesktopAutomationCooldownPolicy(input.draft.cooldown),
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }
      created = automation
      return [...existing, automation]
    },
  })
  if (!created) throw new CodevalancheDesktopAutomationError("create_failed")
  return created
}

export async function updateCodevalancheDesktopAutomation(input: {
  workspaceRoot: string
  automationId: string
  patch: CodevalancheDesktopAutomationPatch
}): Promise<CodevalancheDesktopAutomation | null> {
  assertClaudeCliSelectedModelId(input.patch.modelId)
  let updated: CodevalancheDesktopAutomation | null = null
  await automationsLedger.update({
    workspaceRoot: input.workspaceRoot,
    updater: (existing) => existing.map((automation) => {
      if (automation.id !== input.automationId) return automation
      let edited: CodevalancheDesktopAutomation = {
        ...automation,
        ...(input.patch.name !== undefined ? { name: input.patch.name.trim() } : {}),
        ...(input.patch.description !== undefined ? { description: input.patch.description.trim() } : {}),
        ...(input.patch.instructions !== undefined
          ? { instructions: preserveNonEmptyAutomationInstructions(input.patch.instructions) }
          : {}),
        ...(input.patch.trigger !== undefined ? { trigger: automationTriggerSchema.parse(input.patch.trigger) } : {}),
        ...(input.patch.modelId !== undefined ? { modelId: input.patch.modelId.trim() } : {}),
        ...(input.patch.connectionId !== undefined
          ? { connectionId: normalizeAutomationBindingValue(input.patch.connectionId) }
          : {}),
        ...(input.patch.harnessId !== undefined
          ? { harnessId: normalizeAutomationBindingValue(input.patch.harnessId) }
          : {}),
        ...(input.patch.reasoningEffort !== undefined
          ? { reasoningEffort: normalizeAutomationBindingValue(input.patch.reasoningEffort) }
          : {}),
        nativePermission: normalizeCodevalancheNativePermission(
          input.patch.nativePermission !== undefined ? input.patch.nativePermission
            : ((input.patch.modelId !== undefined && input.patch.modelId !== automation.modelId)
              || (input.patch.connectionId !== undefined && input.patch.connectionId !== automation.connectionId)
              || (input.patch.harnessId !== undefined && input.patch.harnessId !== automation.harnessId)) ? null : automation.nativePermission,
          input.patch.harnessId ?? automation.harnessId,
        ),
        ...(input.patch.enabled !== undefined ? { enabled: input.patch.enabled } : {}),
        ...(input.patch.runMode !== undefined ? { runMode: input.patch.runMode } : {}),
        ...(input.patch.retryPolicy !== undefined
          ? {
            retryPolicy: clampCodevalancheDesktopAutomationRetryPolicy({
              ...automation.retryPolicy,
              ...input.patch.retryPolicy,
            }),
          }
          : {}),
        ...(input.patch.misfirePolicy !== undefined
          ? { misfirePolicy: normalizeCodevalancheDesktopAutomationMisfirePolicy(input.patch.misfirePolicy) }
          : {}),
        ...(input.patch.cooldown !== undefined
          ? {
            cooldown: clampCodevalancheDesktopAutomationCooldownPolicy({
              ...automation.cooldown,
              ...input.patch.cooldown,
            }),
          }
          : {}),
        updatedAt: new Date().toISOString(),
      }
      // The revision moves only when the work itself changed. A description
      // tweak or a pause must not make every captured run look stale.
      if (edited.kind !== "thread_retention" && !hasCodevalancheDesktopAutomationPermission(edited.harnessId, edited.nativePermission)) {
        if (input.patch.enabled === true) throw new Error("automation_native_permission_required")
        edited = { ...edited, enabled: false }
      }
      const behaviorChanged = JSON.stringify(readAutomationBehaviorFields(edited))
        !== JSON.stringify(readAutomationBehaviorFields(automation))
      const next: CodevalancheDesktopAutomation = behaviorChanged
        ? { ...edited, revision: automation.revision + 1 }
        : edited
      updated = next
      return next
    }),
  })
  return updated
}

export async function deleteCodevalancheDesktopAutomation(input: {
  workspaceRoot: string
  automationId: string
  nativeDefinitionReferences?: CodevalancheDesktopAutomationNativeDefinitionReferencesReader
  /** Removes the deleted automation's scheduler entry (#101). Reports its own failures; never undoes the deletion. */
  retireNativeAuthority?: (input: { workspaceRoot: string; automationId: string; remainingAutomationIds: readonly string[] }) => Promise<unknown>
}): Promise<boolean> {
  return withAutomationWorkspaceBarrier(input.workspaceRoot, async () => {
  let deleted = false
  let remainingAutomationIds: string[] = []
  await automationsLedger.update({
    workspaceRoot: input.workspaceRoot,
    updater: (existing) => {
      const next = existing.filter((automation) => automation.id !== input.automationId)
      deleted = next.length !== existing.length
      remainingAutomationIds = next.map((automation) => automation.id)
      return next
    },
  })
  if (deleted) {
    await updateAutomationRunsLedger({
      workspaceRoot: input.workspaceRoot,
      updater: (existing) => existing.filter((run) => run.automationId !== input.automationId),
    })
    await pruneAutomationOccurrenceNotes({ workspaceRoot: input.workspaceRoot, automationId: input.automationId })
    // Before the definition cache is pruned: with the entry gone, nothing in
    // the scheduler references the deleted automation's cached definitions.
    await input.retireNativeAuthority?.({ workspaceRoot: input.workspaceRoot, automationId: input.automationId, remainingAutomationIds }).catch(() => undefined)
    if (input.nativeDefinitionReferences) {
      // Cache cleanup cannot reverse a successful deletion when the native
      // host is unavailable. Failed/unknown reference reads retain the cache.
      await observeAutomationEvidence(input, "cleanup", null, async () => {
        const identity = await input.nativeDefinitionReferences!({ authorityId: `adv1:${codevalancheDesktopAutomationWorkspaceRootDigest(input.workspaceRoot)}:${input.automationId}`, definitionFingerprints: [] })
        await automationDefinitionCache.ledger(identity.storeId).update({
          workspaceRoot: input.workspaceRoot,
          updater: (existing) => pruneDeletedNativeDefinitionEntries(existing, input.automationId, input.nativeDefinitionReferences!),
        })
      }).catch(() => undefined)
    }
  }
  return deleted
  })
}

export async function listCodevalancheDesktopAutomationRuns(input: {
  workspaceRoot: string
  automationId?: string
  limit?: number
}): Promise<CodevalancheDesktopAutomationRun[]> {
  const runs = await automationRunsLedger.read({ workspaceRoot: input.workspaceRoot })
  const filtered = input.automationId
    ? runs.filter((run) => run.automationId === input.automationId)
    : runs
  const ordered = [...filtered].sort((left, right) => right.startedAt.localeCompare(left.startedAt))
  return typeof input.limit === "number" ? ordered.slice(0, Math.max(0, input.limit)) : ordered
}

export interface CodevalancheDesktopAutomationDeliveryProjectionResult {
  readonly applied: boolean
  readonly run: CodevalancheDesktopAutomationRun | null
}

export async function persistCodevalancheDesktopAutomationNativeDefinition(input: {
  readonly workspaceRoot: string
  readonly authorityId: string
  readonly definitionFingerprint: string
  readonly definition: CodevalancheDesktopAutomationRunDefinition
  readonly nativeDefinitionReferences?: CodevalancheDesktopAutomationNativeDefinitionReferencesReader
}): Promise<void> {
  // Parse both sides through the same schema before comparing. JSON property
  // order is not semantic identity, and defaulted fields (such as `kind`) can
  // otherwise make a freshly captured definition look different from the same
  // definition after a ledger read.
  const definition = automationRunDefinitionSchema.parse(input.definition) as CodevalancheDesktopAutomationRunDefinition
  await withAutomationWorkspaceBarrier(input.workspaceRoot, async () => {
  const nativeStoreId = input.nativeDefinitionReferences
    ? (await input.nativeDefinitionReferences({ authorityId: input.authorityId, definitionFingerprints: [] })).storeId : undefined
  const savedCurrent = new Map((await automationsLedger.read(input)).map(automation => {
    const projection = buildCodevalancheDesktopAutomationDeliveryAuthorityProjection({ automation, timeZone: "UTC" })
    return [projection.authorityId, projection.definitionFingerprint] as const
  }))
  await automationDefinitionCache.ledger(nativeStoreId).update({
    workspaceRoot: input.workspaceRoot,
    updater: nativeDefinitionEntriesUpdater({
      added: { authorityId: input.authorityId, definitionFingerprint: input.definitionFingerprint, definition, ...(nativeStoreId ? { nativeStoreId } : {}) },
      max: AUTOMATION_NATIVE_DEFINITIONS_MAX,
      parse: (value) => automationRunDefinitionSchema.parse(value) as CodevalancheDesktopAutomationRunDefinition,
      read: input.nativeDefinitionReferences,
      savedCurrent,
    }),
  })
  })
}

export async function getCodevalancheDesktopAutomationNativeDefinition(input: {
  readonly workspaceRoot: string
  readonly authorityId: string
  readonly definitionFingerprint: string
  readonly nativeDefinitionReferences?: CodevalancheDesktopAutomationNativeDefinitionReferencesReader
}): Promise<CodevalancheDesktopAutomationRunDefinition | null> {
  const ledgers = input.nativeDefinitionReferences
    ? [automationDefinitionCache.ledger((await input.nativeDefinitionReferences({ authorityId: input.authorityId, definitionFingerprints: [] })).storeId), automationDefinitionCache.legacy]
    : await automationDefinitionCache.allLedgers(input.workspaceRoot)
  for (const ledger of ledgers) {
    const definition = (await ledger.read(input)).find(record => record.authorityId === input.authorityId && record.definitionFingerprint === input.definitionFingerprint)?.definition
    if (definition) return definition
  }
  return null
}

/**
 * Projects one already-authoritative native event into run history.
 *
 * This function never decides whether anything is due and never claims work.
 * It only records an event the Rust authority already committed. Projection id
 * replay is a no-op, while delivery id lookup makes a caller retry select the
 * original row even if it supplies a fresh in-memory object.
 */
export const projectCodevalancheDesktopAutomationDeliveryEvent = createNativeDeliveryProjector({
  getDefinition: getCodevalancheDesktopAutomationNativeDefinition,
  readReceipts: automationNativeProjectionReceiptsLedger.read,
  readRuns: automationRunsLedger.read,
  updateRuns: updateAutomationRunsLedger,
  recordReceipt: recordCodevalancheDesktopAutomationNativeProjectionReceipt,
  recordOccurrenceNote: recordAutomationOccurrenceNote,
  evidence: codevalancheDesktopAutomationSuccessEvidence,
})

async function recordCodevalancheDesktopAutomationNativeProjectionReceipt(input: {
  readonly workspaceRoot: string
  readonly projection: CodevalancheDesktopAutomationDeliveryProjectionEvent
}): Promise<boolean> {
  let applied = false
  await automationNativeProjectionReceiptsLedger.update({
    workspaceRoot: input.workspaceRoot,
    updater: (existing) => {
      if (existing.some(({ projectionId }) => projectionId === input.projection.projectionId)) {
        return existing
      }
      applied = true
      return [...existing, {
        projectionId: input.projection.projectionId,
        authorityId: input.projection.authorityId,
        deliveryId: input.projection.deliveryId,
        runId: input.projection.runId,
      }]
    },
  })
  return applied
}

/**
 * Upsert semantics: appending a run with an existing runId replaces the
 * previous row (dedupKey), which is how an in-flight `running` row becomes its
 * terminal record.
 *
 * One replacement is refused: `canceled` is the outcome the user was shown, and
 * a later writer (a loop that settled after the abort, a stale reconciler) may
 * not turn it back into success or failure.
 */
export async function recordCodevalancheDesktopAutomationRun(input: {
  workspaceRoot: string
  run: CodevalancheDesktopAutomationRun
}): Promise<void> {
  await updateAutomationRunsLedger({
    workspaceRoot: input.workspaceRoot,
    updater: (existing) => {
      const previous = existing.find((run) => run.runId === input.run.runId)
      if (previous && previous.outcome === "canceled" && input.run.outcome !== "canceled") {
        return existing
      }
      return [...existing, input.run]
    },
  })
}

export function newCodevalancheDesktopAutomationRunId(): string {
  return `arun_${randomUUID().replace(/-/g, "").slice(0, 12)}`
}

/**
 * The schedule anchor is the newest instant the scheduler has already
 * accounted for: the automation's creation plus every recorded scheduled slot
 * (fired or skipped). Slots at or before the anchor are settled history.
 */
export function resolveCodevalancheDesktopAutomationScheduleAnchorMs(
  automation: CodevalancheDesktopAutomation,
  runs: readonly CodevalancheDesktopAutomationRun[],
): number {
  let anchorMs = Date.parse(automation.createdAt) || 0
  if (isScheduleTrigger(automation.trigger)) {
    for (const run of runs) {
      if (run.automationId !== automation.id || !run.scheduledFor) continue
      const slotMs = Date.parse(run.scheduledFor)
      if (Number.isFinite(slotMs) && slotMs > anchorMs) anchorMs = slotMs
    }
  }
  return anchorMs
}

function resolveUniqueAutomationSlug(
  name: string,
  existing: readonly CodevalancheDesktopAutomation[],
): string {
  const base = normalizeAutomationSlug(name)
  const taken = new Set(existing.map((automation) => automation.slug))
  if (!taken.has(base)) return base
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`
    if (!taken.has(candidate)) return candidate
  }
  throw new CodevalancheDesktopAutomationError("slug_exhausted")
}

function preserveNonEmptyAutomationInstructions(value: string) {
  if (!value.trim()) throw new CodevalancheDesktopAutomationError("instructions_required")
  return value
}
