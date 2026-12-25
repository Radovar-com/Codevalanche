import type { AgentLoopModelRoutingMetadata } from "../ai/modelRoutingPersistedTypes.ts"
import type { CodevalancheNativePermission } from "../ai/codevalancheNativePermission.ts"

import type {
  DeliveryKindV1,
  MisfirePolicyV1 as CodevalancheDesktopAutomationMisfirePolicy,
  RetryStrategyV1 as CodevalancheDesktopAutomationRetryStrategy,
  SchedulePresetV1 as CodevalancheDesktopAutomationSchedulePreset,
} from "../generated/contracts/automation-delivery/types.ts"

export type CodevalancheDesktopAutomationTrigger =
  | { readonly type: "manual" }
  | {
      readonly type: "schedule"
      readonly preset: CodevalancheDesktopAutomationSchedulePreset
      readonly time?: string
      readonly weekday?: number
    }

export type CodevalancheDesktopAutomationRunOutcome =
  | "running"
  | "success"
  /** The loop finished its turn but a proposed diff/approval awaits the user. */
  | "waiting_review"
  | "failed"
  /** The user stopped this exact run. Distinct from `failed`: nothing broke. */
  | "canceled"
  | "no_findings"
  | "skipped"

export type CodevalancheDesktopAutomationSkipReason =
  | "computer_asleep"
  | "previous_run_running"
  | "another_automation_running"
  | "app_closed"
  | "cooldown_active"

/**
 * Why the native authority did not start a due scheduled occurrence, in its own
 * words (`authority.rs` `claim_due`). Deliberately not mapped onto the legacy
 * skip reasons above: those name causes the authority does not know.
 */
export type CodevalancheDesktopAutomationNativeSkipReason = "misfire_policy" | "cooldown" | "previous_run_running"

/**
 * A scheduled occurrence the native authority declined to start, as its
 * `occurrence_skipped` projection reported it. It is a note in the history, NOT
 * a run: it has no run id, and nothing that counts, retries or cools down runs
 * ever reads it.
 */
export interface CodevalancheDesktopAutomationOccurrenceNote {
  readonly projectionId: string
  readonly authorityId: string
  readonly automationId: string
  /** The slot the authority did not start. */
  readonly scheduledForMs: number
  /** When the authority made that decision. */
  readonly occurredAtMs: number
  readonly skipReason: CodevalancheDesktopAutomationNativeSkipReason
}

/**
 * `cooldown` and `misfire_policy` consume the slot: it is skipped. A collision
 * with a run in progress leaves the slot claimable (`authority.rs` keeps it as
 * `deferred_occurrence_ms`): it is deferred, not skipped.
 */
type CodevalancheDesktopAutomationOccurrenceDisposition = "skipped" | "deferred"

export interface CodevalancheDesktopAutomationOccurrenceEntry extends CodevalancheDesktopAutomationOccurrenceNote {
  readonly disposition: CodevalancheDesktopAutomationOccurrenceDisposition
}

/**
 * What happens to a schedule slot that elapsed while Codevalanche was closed or the
 * machine slept. `skip` records the miss truthfully; `run_once` fires at most
 * one catch-up for the newest missed slot. There is no "replay everything".
 */
export type { CodevalancheDesktopAutomationMisfirePolicy }

export interface CodevalancheDesktopAutomationCooldownPolicy {
  readonly enabled: boolean
  /** Consecutive failed or canceled attempts that trip the cooldown. */
  readonly afterConsecutiveFailures: number
  readonly cooldownMs: number
}

const CODEVALANCHE_DESKTOP_AUTOMATION_COOLDOWN_BOUNDS = {
  afterConsecutiveFailures: { min: 1, max: 10 },
  cooldownMs: { min: 60_000, max: 24 * 60 * 60_000 },
} as const

export const CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_COOLDOWN_POLICY: CodevalancheDesktopAutomationCooldownPolicy = {
  enabled: false,
  afterConsecutiveFailures: 3,
  cooldownMs: 30 * 60_000,
}

type CodevalancheDesktopAutomationExecutionLocality = "local" | "cloud"

type CodevalancheDesktopAutomationRunMode = "worktree" | "local"

/**
 * Agent automations run the model loop. Thread-retention automations are an
 * internal, workspace-scoped job claimed by the same durable delivery
 * authority but executed by the retention executor instead of a model.
 * Missing means `agent` for ledgers written before this discriminator existed.
 */
export type CodevalancheDesktopAutomationKind = "agent" | "thread_retention"

export type { CodevalancheDesktopAutomationRetryStrategy }

export interface CodevalancheDesktopAutomationRetryPolicy {
  readonly strategy: CodevalancheDesktopAutomationRetryStrategy
  /** Total attempts allowed for one root run, the first attempt included. */
  readonly maxAttempts: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
  /**
   * A run the user stopped is retried only when they explicitly asked for
   * that; otherwise a cancel that silently came back would defeat the cancel.
   */
  readonly retryCanceled: boolean
}

const CODEVALANCHE_DESKTOP_AUTOMATION_RETRY_BOUNDS = {
  maxAttempts: { min: 1, max: 10 },
  baseDelayMs: { min: 1_000, max: 60 * 60_000 },
  maxDelayMs: { min: 1_000, max: 6 * 60 * 60_000 },
} as const

export const CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_RETRY_POLICY: CodevalancheDesktopAutomationRetryPolicy = {
  strategy: "none",
  maxAttempts: 1,
  baseDelayMs: 60_000,
  maxDelayMs: 15 * 60_000,
  retryCanceled: false,
}

export interface CodevalancheDesktopAutomation {
  readonly nativePermission?: CodevalancheNativePermission | null
  readonly kind?: CodevalancheDesktopAutomationKind
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly instructions: string
  readonly stopCondition?: string
  readonly watch?: { readonly file: string; readonly pendingId?: string; readonly declined?: boolean }
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly executionLocality: CodevalancheDesktopAutomationExecutionLocality
  readonly runMode: CodevalancheDesktopAutomationRunMode
  readonly trigger: CodevalancheDesktopAutomationTrigger
  readonly modelId: string
  /** Exact native account/endpoint selected when this definition was saved. */
  readonly connectionId: string | null
  /** Exact native harness selected when this definition was saved. */
  readonly harnessId: string | null
  /** The level the person chose, one the model declared; null is Default (the harness's own, none sent). */
  readonly reasoningEffort: string | null
  readonly enabled: boolean
  readonly retryPolicy: CodevalancheDesktopAutomationRetryPolicy
  readonly misfirePolicy: CodevalancheDesktopAutomationMisfirePolicy
  readonly cooldown: CodevalancheDesktopAutomationCooldownPolicy
  /**
   * Bumped whenever a field that changes what a run DOES is edited. History
   * keeps the revision it executed, so editing an automation never rewrites
   * what already ran.
   */
  readonly revision: number
  readonly memoryRef?: string
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * The exact definition a run executed, frozen into its history row. A retry
 * replays this, not whatever the automation says today.
 */
export interface CodevalancheDesktopAutomationRunDefinition {
  readonly watchFile?: string
  readonly nativePermission?: CodevalancheNativePermission | null
  readonly kind?: CodevalancheDesktopAutomationKind
  readonly automationId: string
  readonly revision: number
  readonly digest: string
  readonly name: string
  readonly instructions: string
  readonly modelId: string
  /** Replayed by a retry, so account, harness and reasoning never drift. */
  readonly connectionId?: string | null
  readonly harnessId?: string | null
  readonly reasoningEffort?: string | null
  readonly runMode: CodevalancheDesktopAutomationRunMode
  readonly trigger: CodevalancheDesktopAutomationTrigger
  readonly retryPolicy: CodevalancheDesktopAutomationRetryPolicy
  readonly misfirePolicy: CodevalancheDesktopAutomationMisfirePolicy
}

interface CodevalancheDesktopAutomationFinding {
  readonly id: string
  readonly title: string
  readonly severity: "high" | "medium" | "low" | "info"
  readonly path?: string
  readonly detail?: string
}

interface CodevalancheDesktopAutomationRetentionUndoReceipt {
  readonly expiresAt: string
  readonly archived: readonly {
    readonly threadId: string
    readonly updatedAt: string
  }[]
}

// Native delivery calls the scheduled trigger "scheduled". Studio stores it as "schedule".
type CodevalancheDesktopAutomationTriggerFired = Exclude<DeliveryKindV1, "scheduled"> | "schedule"

/** Stable native identities only; lease fences remain owned by the native authority. */
export interface CodevalancheDesktopAutomationNativeAuthorityIdentity {
  readonly authorityId: string
}

export interface CodevalancheDesktopAutomationNativeDeliveryIdentity {
  readonly deliveryId: string
}

export interface CodevalancheDesktopAutomationNativeRootIdentity {
  readonly rootOccurrenceId: string
}

export interface CodevalancheDesktopAutomationNativeProjectionIdentity {
  readonly projectionId: string
}

export interface CodevalancheDesktopAutomationRun {
  readonly runId: string
  readonly automationId: string
  readonly conversationId?: string
  readonly triggerFired: CodevalancheDesktopAutomationTriggerFired
  readonly startedAt: string
  readonly finishedAt?: string
  readonly outcome: CodevalancheDesktopAutomationRunOutcome
  /** Optional native admission fact; old rows retain their existing meaning. */
  readonly admissionState?: "pending" | "admitted"
  readonly skipReason?: CodevalancheDesktopAutomationSkipReason
  readonly mode: CodevalancheDesktopAutomationRunMode
  readonly worktreePath?: string
  readonly findings: readonly CodevalancheDesktopAutomationFinding[]
  readonly changedPaths: readonly string[]
  readonly scheduledFor?: string
  readonly interruptedByRestart?: boolean
  readonly changeCheck?: "unchanged" | "changed" | "unavailable"
  readonly changeReviewId?: string
  /** Automatic retry was withheld because its prior result could not be verified. */
  readonly recoveryUnconfirmed?: boolean
  /**
   * Set the moment a cancel is accepted for this exact run, while it is still
   * `running`. It is durable on purpose: after a restart an unresolved cancel
   * must reconcile to `canceled`, not to a generic interrupted failure.
   */
  readonly cancelRequestedAt?: string
  readonly canceledAt?: string
  /** True when the cooperative stop did not settle and the abort authority fired. */
  readonly cancelEscalated?: boolean
  /** The definition this attempt executed. Absent only on pre-revision rows. */
  readonly definition?: CodevalancheDesktopAutomationRunDefinition
  /** 1-based; the first attempt of a root run is attempt 1. */
  readonly attempt?: number
  /** First attempt of this chain. Absent means the row IS the root. */
  readonly rootRunId?: string
  readonly retryOfRunId?: string
  /** The delivery was closed without executing effects already completed. */
  readonly deliveryResolution?: "source_succeeded" | "source_waiting_review"
  /**
   * Durable waiting-retry state: this attempt failed and the next one is due at
   * this instant. Cleared by the arrival of the attempt that carries
   * `retryOfRunId === this.runId`.
   */
  readonly retryScheduledFor?: string
  /** Terminal, visible: the policy's attempt budget for this chain is spent. */
  readonly retryAttemptsExhausted?: boolean
  /** The user asked for this attempt by hand rather than the policy scheduling it. */
  readonly manualRetry?: boolean
  /** Kernel run id of the internal agent loop run backing this automation run. */
  readonly agentRunId?: string
  /** Final assistant text of the run, truncated for the run-history ledger. */
  readonly summary?: string
  readonly stopDecision?:
    | { readonly decision: "continue" | "stop"; readonly reason: string }
    | { readonly decision: "invalid" }
  readonly error?: string
  readonly pendingDiffApprovalId?: string
  /** Present only for a retention run that archived at least one conversation. */
  readonly retentionUndoReceipt?: CodevalancheDesktopAutomationRetentionUndoReceipt
  /** Native authority identity which admitted this run. */
  readonly nativeAuthority?: CodevalancheDesktopAutomationNativeAuthorityIdentity
  /** One durable native delivery maps to exactly one run row. */
  readonly nativeDelivery?: CodevalancheDesktopAutomationNativeDeliveryIdentity
  /** Root occurrence shared by every retry attempt in the native chain. */
  readonly nativeRoot?: CodevalancheDesktopAutomationNativeRootIdentity
  /** Applied native events, retained so a peek replay is an idempotent no-op. */
  readonly nativeProjections?: readonly CodevalancheDesktopAutomationNativeProjectionIdentity[]
  /**
   * The concrete model this attempt actually ran on, recorded the moment the
   * Auto sentinel resolves and BEFORE the loop can spend a token — so "what did
   * it pick?" is answerable from the row while the run is still `running`, and
   * from the terminal row of a run the user stopped mid-flight. Present only
   * when routing decided on the run's behalf; a concrete manual selection is
   * already answered by `definition.modelId`.
   *
   * Structured on purpose: the id must be machine-readable, not parsed back
   * out of `modelRouting.explanation` prose.
   */
  readonly resolvedModelId?: string
  /**
   * Auto Model Routing decision-card trail for this attempt. Present only when
   * the definition's modelId was the Auto sentinel — a concrete manual
   * selection needs no trail because nothing was decided on the run's behalf.
   * The same shape the interactive agent loop persists.
   *
   * `fallbackChain` is deliberately EMPTY on this surface, and that is not an
   * oversight. The automations runtime hands the desktop agent loop one
   * `modelId` and one invoker, and that loop exposes no channel through which
   * a chain could be walked (`invokeModelWithFallbackChain` is reachable from
   * the workspace native-harness surface, never from
   * here). Recording the engine's runner-up list would promise behaviour this
   * surface is structurally incapable of performing — a false receipt, which
   * the no-silent-fallback decision exists to prevent, and which is worse than
   * no receipt because it will be believed. What the row records is exactly
   * what the runtime does: one model, chosen for the stated reason, and an
   * honest failed row if that model fails.
   */
  readonly modelRouting?: AgentLoopModelRoutingMetadata
}

/**
 * Every refusal this surface can raise, as a value rather than as a substring of
 * an English sentence.
 *
 * The codes were already stable — `codevalanche_desktop_automation_<code>[:detail]`
 * was the convention every throw here already followed — but a caller could only
 * recover the code by parsing the message, which is a contract nothing enforced:
 * an edit that reworded a throw broke every reader silently. The class carries
 * the code as a field and BUILDS the same message from it, so the wire format
 * and the typed form cannot drift apart, and the existing messages are unchanged
 * byte for byte.
 */
export type CodevalancheDesktopAutomationErrorCode =
  | "limit_reached"
  | "create_failed"
  | "slug_exhausted"
  | "instructions_required"
  | "run_trail_unwalkable"
  | "run_model_id_uncanonical"

export class CodevalancheDesktopAutomationError extends Error {
  readonly code: CodevalancheDesktopAutomationErrorCode
  readonly detail: string

  constructor(code: CodevalancheDesktopAutomationErrorCode, detail = "") {
    super(detail
      ? `codevalanche_desktop_automation_${code}:${detail}`
      : `codevalanche_desktop_automation_${code}`)
    this.name = "CodevalancheDesktopAutomationError"
    this.code = code
    this.detail = detail
  }
}

export function normalizeAutomationSlug(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")

  return slug || "automation"
}

/** Rows written before attempts existed are attempt 1 of their own chain. */
export function resolveCodevalancheDesktopAutomationRunAttempt(
  run: Pick<CodevalancheDesktopAutomationRun, "attempt">,
): number {
  return typeof run.attempt === "number" && run.attempt >= 1 ? run.attempt : 1
}

export function resolveCodevalancheDesktopAutomationRootRunId(
  run: Pick<CodevalancheDesktopAutomationRun, "runId" | "rootRunId">,
): string {
  return run.rootRunId || run.runId
}

export function clampCodevalancheDesktopAutomationRetryPolicy(
  policy: Partial<CodevalancheDesktopAutomationRetryPolicy> | undefined,
): CodevalancheDesktopAutomationRetryPolicy {
  const defaults = CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_RETRY_POLICY
  const bounds = CODEVALANCHE_DESKTOP_AUTOMATION_RETRY_BOUNDS
  const strategy: CodevalancheDesktopAutomationRetryStrategy =
    policy?.strategy === "fixed" || policy?.strategy === "exponential" ? policy.strategy : "none"
  const clamp = (value: unknown, range: { min: number; max: number }, fallback: number) => {
    const numeric = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback
    return Math.min(range.max, Math.max(range.min, numeric))
  }
  const baseDelayMs = clamp(policy?.baseDelayMs, bounds.baseDelayMs, defaults.baseDelayMs)
  // A max below the base would silently shorten every delay; raise it instead
  // of quietly rewriting what the user asked for.
  const maxDelayMs = Math.max(baseDelayMs, clamp(policy?.maxDelayMs, bounds.maxDelayMs, defaults.maxDelayMs))
  return {
    strategy,
    // "No retry" is exactly one attempt. The Automations form kept its hidden
    // attempts field at 3 when No retry was chosen, the ledger stored
    // {none, 3}, and the native delivery authority — which accepts `none` only
    // with a budget of one (authority.rs `validate_retry_policy`) — refused
    // every Run now and every scheduled slot of that automation with
    // `retry_policy_invalid` (Q36, 2026-09-25). Normalised here, on the one
    // path every write and every ledger read goes through, so a row stored
    // that way reads back runnable.
    //
    // A retry strategy with a budget of one attempt is a policy that looks
    // active and never retries; it needs room for at least one retry.
    maxAttempts: strategy === "none"
      ? 1
      : Math.max(2, clamp(policy?.maxAttempts, bounds.maxAttempts, defaults.maxAttempts)),
    baseDelayMs,
    maxDelayMs,
    retryCanceled: policy?.retryCanceled === true,
  }
}

export function clampCodevalancheDesktopAutomationCooldownPolicy(
  cooldown: Partial<CodevalancheDesktopAutomationCooldownPolicy> | undefined,
): CodevalancheDesktopAutomationCooldownPolicy {
  const defaults = CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_COOLDOWN_POLICY
  const bounds = CODEVALANCHE_DESKTOP_AUTOMATION_COOLDOWN_BOUNDS
  const clamp = (value: unknown, range: { min: number; max: number }, fallback: number) => {
    const numeric = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback
    return Math.min(range.max, Math.max(range.min, numeric))
  }
  return {
    enabled: cooldown?.enabled === true,
    afterConsecutiveFailures: clamp(
      cooldown?.afterConsecutiveFailures,
      bounds.afterConsecutiveFailures,
      defaults.afterConsecutiveFailures,
    ),
    cooldownMs: clamp(cooldown?.cooldownMs, bounds.cooldownMs, defaults.cooldownMs),
  }
}

export function normalizeCodevalancheDesktopAutomationMisfirePolicy(
  value: unknown,
): CodevalancheDesktopAutomationMisfirePolicy {
  return value === "skip" ? "skip" : "run_once"
}

export function isScheduleTrigger(
  trigger: CodevalancheDesktopAutomationTrigger,
): trigger is Extract<CodevalancheDesktopAutomationTrigger, { readonly type: "schedule" }> {
  return trigger.type === "schedule"
}
