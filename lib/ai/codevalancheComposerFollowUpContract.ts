/**
 * What happens to a message the user writes while a run is still going, and
 * what may happen to a question the run asks while nobody is watching.
 *
 * WHY ONE MODULE. These were three separate product surfaces — "Interaction
 * behavior", "Follow-up behavior" and "Queued Messages" — that all answered the
 * same question in different vocabularies, so a user could set them into a
 * combination that contradicted itself. There is now ONE decision, spelled
 * once, and everything else (composer copy, the queue panel, auto-continue)
 * reads it from here.
 *
 * WHY NOTHING HERE SIMULATES ANYTHING. Both risky behaviors in this file —
 * steering a live run, and continuing a question without the user — are
 * capability-gated against a harness DECLARATION, never against a provider
 * name and never against a guess. Steering is delivered by the harness's own
 * safe input operation or it is not offered; a message is never smuggled into
 * a running turn as prompt text. Auto-continue answers nothing: it resumes a
 * question the harness itself marked resumable, and only after the exhaustive
 * refusal list below has cleared it.
 */

export const CODEVALANCHE_COMPOSER_FOLLOW_UP_BEHAVIORS = ["queue", "steer"] as const

export type CodevalancheComposerFollowUpBehavior =
  (typeof CODEVALANCHE_COMPOSER_FOLLOW_UP_BEHAVIORS)[number]

/**
 * Queue is the default and the recommendation, and it is the only option that
 * needs no capability at all: a queued message is Codevalanche's own list, is
 * visible, editable and removable, and is submitted after the current run ends.
 * Steer needs the harness to own the delivery, so it can be missing.
 */
// Steer where the harness can take it, queue everywhere else: a message typed
// while the agent works should reach it the way it does in the CLI (owner
// decision 2026-09-02). Queue still needs no capability and remains the
// fallback the resolver degrades to.
export const CODEVALANCHE_COMPOSER_DEFAULT_FOLLOW_UP_BEHAVIOR: CodevalancheComposerFollowUpBehavior = "steer"

/**
 * How a harness may accept a message that arrives mid-run.
 *
 * `native_safe_input` is the ONLY value that earns the Steer option. It means
 * the harness exposes an operation that takes a user message during an active
 * turn and delivers it at a boundary the harness itself defines. `unsupported`
 * means Codevalanche has no such operation — and the correct product behavior
 * is to hide Steer, not to approximate it by appending text to the prompt or
 * by aborting the run and restarting it with the message glued on.
 */
export type CodevalancheHarnessFollowUpDelivery = "native_safe_input" | "unsupported"

export type CodevalancheComposerFollowUpCapability = {
  /** True only when the active harness declares `native_safe_input`. */
  readonly steerSupported: boolean
  /** The behavior actually in force once the stored preference meets reality. */
  readonly effectiveBehavior: CodevalancheComposerFollowUpBehavior
  /**
   * Present when the user's stored choice could not be honored. Copy, not a
   * code: the composer shows it instead of silently degrading to Queue.
   */
  readonly unsupportedReason: string | null
  /** The harness the refused steer was meant for, so the interface can name it in the reader's language. */
  readonly unsupportedHarnessLabel?: string | null
}

/**
 * `refused_queue_required`: a definite non-delivery whose reason is the
 * conversation itself (Projects: a historical or closed thread, a project not
 * active, an owner answer awaited, a run no longer current) -- the message is
 * queued like any refusal, but the sentence must not blame the agent.
 * `taken_over`: refused, and another window already has the refusal, so the
 * words are that window's to queue: this one neither sends nor queues them.
 */
export type CodevalancheComposerSteerDelivery = "delivered" | "refused" | "refused_queue_required" | "indeterminate" | "taken_over"

export type CodevalancheComposerSteerAttempt = {
  /** Local owner of this pending attempt. A later edit can have the same words. */
  readonly contentIntent?: string
  readonly runId: string
  readonly message: string
  readonly messageId: string
  /** The message's files, as attachment-store references (`SteerMaterialsSchema`); part of its body identity. */
  readonly materials?: readonly { readonly type: "attachment"; readonly batchId: string; readonly id: string }[]
  /** "now": stop the running turn and start the next one with this message (stop and redirect). */
  readonly mode?: "now"
}

/**
 * Every answer that says, for certain, the message did NOT reach the agent.
 * The host's own definite list (`definite_refusal` in codevalanche-agent-control's
 * steer.rs, prefixed `steer_` here; a test keeps the two together) plus the client's local refusals that stop a send before it leaves
 * (`codevalancheSteerClientReceipt.ts`). Anything else -- a 503, a lost answer,
 * an unrecognized code -- may have been delivered and stays indeterminate.
 *
 * RETIRED HERE: only `steer_run_not_live` and `steer_turn_rejected` counted,
 * so a closed stdin or an identity conflict kept the message in the box as
 * "unconfirmed" forever instead of queueing it.
 */
export const CODEVALANCHE_COMPOSER_STEER_DEFINITE_REFUSALS: ReadonlySet<string> = new Set([
  "steer_run_not_live",
  "steer_message_empty",
  "steer_message_identity_required",
  "steer_message_identity_conflict",
  "steer_stdin_closed",
  "steer_turn_rejected",
  "steer_run_not_live_or_identity_missing",
  "steer_gemini_cli_follow_up_unsupported",
  "steer_pi_steer_refused",
  // The turn was closing: refused before the agent was sent anything.
  "steer_retained_cli_check_failed",
  "steer_actor_stopping",
  "steer_actor_closed",
  "steer_actor_handed_over",
  "steer_actor_mailbox_full",
  "steer_materials_unsupported",
  "steer_body_identity_conflict",
  // Files and stop-and-redirect, refused before any native write.
  "steer_materials_invalid",
  "steer_mode_invalid",
  "steer_attachments_unsupported",
  "steer_attachments_refused",
  "steer_now_unsupported",
  // Projects' steer authority, decided before any native write.
  "steer_queue_required",
  "steer_policy_refused",
])

/** Only explicit native non-acceptance authorizes falling back to the queue. */
export function classifyCodevalancheComposerSteerDelivery(input: {
  readonly responseOk: boolean
  readonly status: number
  readonly error?: string | null
}): CodevalancheComposerSteerDelivery {
  if (input.responseOk) return "delivered"
  if (
    (input.status === 409 || input.status === 400)
    && typeof input.error === "string"
    && CODEVALANCHE_COMPOSER_STEER_DEFINITE_REFUSALS.has(input.error)
  ) {
    return input.error === "steer_queue_required" ? "refused_queue_required" : "refused"
  }
  return "indeterminate"
}

/**
 * A command that rewrites the session itself rather than speaking to the turn,
 * from the harnesses' own command lists: `/compact` (Claude Code's, and the one
 * native command in Codex's pinned catalog) and `/clear` (Claude Code's; Codex's
 * catalog maps it to New task, a control that never reaches a send). It is
 * never steered: it waits for the live turn to end, as Claude Code does with
 * input typed while it works (owner, 11 Oct 2026) -- whether it is sent from
 * the composer or from a queued row. Arguments follow a space; a leading space
 * makes the text words (R3 FB1).
 */
export function isCodevalancheComposerSessionCommand(message: unknown): boolean {
  return typeof message === "string" && /^\/(?:compact|clear)(?:\s|$)/u.test(message)
}

/** Reuse one identity for retries of the exact same message against the same run. */
export function resolveCodevalancheComposerSteerAttempt(input: {
  readonly pending: CodevalancheComposerSteerAttempt | null
  readonly runId: string
  readonly message: string
  readonly buildMessageId: () => string
  readonly materials?: CodevalancheComposerSteerAttempt["materials"]
  readonly mode?: CodevalancheComposerSteerAttempt["mode"]
}): CodevalancheComposerSteerAttempt {
  const materials = input.materials?.length ? { materials: input.materials } : {}
  const mode = input.mode ? { mode: input.mode } : {}
  // Other files are another message: the same identity with other files would be a conflict.
  if (input.pending?.runId === input.runId && input.pending.message === input.message
    && JSON.stringify(input.pending.materials ?? []) === JSON.stringify(input.materials ?? [])) {
    // The very same attempt when nothing about how it goes changed.
    if (input.pending.mode === input.mode) return input.pending
    const { mode: _previousMode, ...pending } = input.pending
    return { ...pending, ...mode }
  }
  return { runId: input.runId, message: input.message, messageId: input.buildMessageId(), ...materials, ...mode }
}

/**
 * Resolve the behavior for the CURRENT run from the stored preference and the
 * active harness's declaration.
 *
 * Queue never consults the declaration — degrading Steer to Queue is safe and
 * loses nothing; upgrading Queue to Steer is not, and never happens here.
 */
export function resolveCodevalancheComposerFollowUpCapability(input: {
  readonly preference: CodevalancheComposerFollowUpBehavior
  readonly harnessLabel?: string | null
  readonly delivery: CodevalancheHarnessFollowUpDelivery | null | undefined
  /** True only when the selected harness adapter can deliver a live message. */
  readonly nativeInputAdapter?: boolean
}): CodevalancheComposerFollowUpCapability {
  const steerSupported = input.delivery === "native_safe_input" && input.nativeInputAdapter === true
  if (input.preference !== "steer") {
    return { steerSupported, effectiveBehavior: "queue", unsupportedReason: null }
  }
  if (steerSupported) {
    return { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null }
  }
  const harness = input.harnessLabel?.trim()
  return {
    steerSupported: false,
    effectiveBehavior: "queue",
    unsupportedHarnessLabel: harness || null,
    unsupportedReason: harness
      ? `${harness} does not expose a native steering operation, so this message will be queued.`
      : "The active harness does not expose a native steering operation, so this message will be queued.",
  }
}

/**
 * The behavior of the OTHER send key while a run is going (Ctrl+Enter, ⌘↩ on
 * a Mac), or null when there is no other way to send this message.
 *
 * WHY PER MESSAGE. Steer or Queue used to be a setting only: changing it for
 * one message cost four clicks in Settings and left the conversation (drumul
 * zilei, 28 Nov 2026). Enter keeps the setting; the other key does the
 * opposite for this one message. Queue needs no capability, so it is always
 * reachable from Steer; Steer is reachable only where the harness can take it.
 */
export function resolveCodevalancheComposerAlternateFollowUpBehavior(
  capability: Pick<CodevalancheComposerFollowUpCapability, "effectiveBehavior" | "steerSupported"> | null | undefined,
): CodevalancheComposerFollowUpBehavior | null {
  if (!capability) return null
  if (capability.effectiveBehavior === "steer") return "queue"
  return capability.steerSupported === true ? "steer" : null
}

/** The behavior one message goes with: the setting, or its opposite when the other send key was used. */
export function resolveCodevalancheComposerFollowUpBehaviorForMessage(
  capability: Pick<CodevalancheComposerFollowUpCapability, "effectiveBehavior" | "steerSupported">,
  alternate: boolean,
): CodevalancheComposerFollowUpBehavior {
  return (alternate ? resolveCodevalancheComposerAlternateFollowUpBehavior(capability) : null) ?? capability.effectiveBehavior
}

// ---------------------------------------------------------------------------
// Automatically continue non-critical questions
// ---------------------------------------------------------------------------

/** Quick values offered beside Custom, in minutes. */
export const CODEVALANCHE_COMPOSER_AUTO_CONTINUE_QUICK_WAIT_MINUTES = [5, 15, 30, 60] as const

/** Custom range bounds, in minutes: one minute through twenty-four hours. */
export const CODEVALANCHE_COMPOSER_AUTO_CONTINUE_MIN_WAIT_MINUTES = 1
export const CODEVALANCHE_COMPOSER_AUTO_CONTINUE_MAX_WAIT_MINUTES = 24 * 60

/**
 * The stored default. Note this is the stored WAIT, not the feature: the
 * feature itself is OFF by default, and the wait keeps its value while the
 * toggle is off so turning it back on does not silently re-pick a number.
 */
export const CODEVALANCHE_COMPOSER_AUTO_CONTINUE_DEFAULT_WAIT_MINUTES = 5

export function clampCodevalancheComposerAutoContinueWaitMinutes(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return CODEVALANCHE_COMPOSER_AUTO_CONTINUE_DEFAULT_WAIT_MINUTES
  }
  const rounded = Math.round(value)
  if (rounded < CODEVALANCHE_COMPOSER_AUTO_CONTINUE_MIN_WAIT_MINUTES) {
    return CODEVALANCHE_COMPOSER_AUTO_CONTINUE_MIN_WAIT_MINUTES
  }
  if (rounded > CODEVALANCHE_COMPOSER_AUTO_CONTINUE_MAX_WAIT_MINUTES) {
    return CODEVALANCHE_COMPOSER_AUTO_CONTINUE_MAX_WAIT_MINUTES
  }
  return rounded
}

export function isCodevalancheComposerAutoContinueQuickWait(minutes: number): boolean {
  return (CODEVALANCHE_COMPOSER_AUTO_CONTINUE_QUICK_WAIT_MINUTES as readonly number[]).includes(minutes)
}

/**
 * The categories that are NEVER auto-continued, whatever the wait says and
 * whatever the harness reports.
 *
 * This list is the whole safety argument for the feature, so it is data rather
 * than a chain of `if`s scattered through the runtime: a reviewer can read the
 * refusals in one place, and a test can assert every one of them.
 */
export const CODEVALANCHE_COMPOSER_AUTO_CONTINUE_REFUSED_KINDS = [
  "approval",
  "permission_request",
  "destructive_action",
  "authentication",
  "credentials",
  "purchase",
  "external_communication",
] as const

export type CodevalancheComposerAutoContinueRefusedKind =
  (typeof CODEVALANCHE_COMPOSER_AUTO_CONTINUE_REFUSED_KINDS)[number]

/**
 * What a pending harness question is. `non_critical_question` is the ONLY
 * value that can ever be auto-continued, and it is a positive claim the
 * producer has to make — an unrecognized or absent kind is refused, so a new
 * harness question type is safe on the day it appears rather than on the day
 * somebody remembers to classify it.
 */
export type CodevalancheComposerPendingQuestionKind =
  | CodevalancheComposerAutoContinueRefusedKind
  | "non_critical_question"

export type CodevalancheComposerAutoContinueDecision =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: string; readonly code: CodevalancheComposerAutoContinueRefusalCode }

/** The closed reasons an automatic continuation is refused; the interface words them by code (`codevalancheFollowUpCopy.ts`). */
export type CodevalancheComposerAutoContinueRefusalCode =
  | "disabled" | "user_responding" | "no_safe_resume" | "not_non_critical" | "no_resume_handle"
  | CodevalancheComposerAutoContinueRefusedKind

const REFUSAL_COPY: Readonly<Record<CodevalancheComposerAutoContinueRefusedKind, string>> = {
  approval: "Approvals are never continued automatically.",
  permission_request: "Permission requests are never continued automatically.",
  destructive_action: "Destructive actions are never continued automatically.",
  authentication: "Authentication is never continued automatically.",
  credentials: "Credential requests are never continued automatically.",
  purchase: "Purchases are never continued automatically.",
  external_communication: "External communication is never continued automatically.",
}

/**
 * Decide whether one pending question may be continued without the user.
 *
 * Every arm is a denial except the last, and the last needs three separate
 * positives: the feature is on, the harness classified the question as
 * non-critical, and the harness exposes a resume operation it owns. Missing
 * any of them is a refusal with a reason the UI can show.
 */
export function decideCodevalancheComposerAutoContinue(input: {
  readonly enabled: boolean
  readonly kind: CodevalancheComposerPendingQuestionKind | string | null | undefined
  /** True only when the harness itself published a safe resume operation. */
  readonly harnessSupportsSafeResume: boolean
  /** Opaque handle published on this exact pending question by the harness. */
  readonly nativeResumeHandle?: string | null
  /** True while the user is typing an answer; a started reply always wins. */
  readonly userIsResponding?: boolean
}): CodevalancheComposerAutoContinueDecision {
  if (!input.enabled) {
    return { eligible: false, code: "disabled", reason: "Automatic continuation is off." }
  }
  if (input.userIsResponding === true) {
    return { eligible: false, code: "user_responding", reason: "You started answering, so the countdown stopped." }
  }
  if (!input.harnessSupportsSafeResume) {
    return {
      eligible: false,
      code: "no_safe_resume",
      reason: "This harness does not expose a safe resume operation, so the question waits for you.",
    }
  }
  const refused = (CODEVALANCHE_COMPOSER_AUTO_CONTINUE_REFUSED_KINDS as readonly string[])
    .find((entry) => entry === input.kind) as CodevalancheComposerAutoContinueRefusedKind | undefined
  if (refused) return { eligible: false, code: refused, reason: REFUSAL_COPY[refused] }
  if (input.kind !== "non_critical_question") {
    // Unknown or absent classification. Fail closed: the safest documented
    // assumption about a question nobody classified is that it matters.
    return { eligible: false, code: "not_non_critical", reason: "This question was not reported as non-critical, so it waits for you." }
  }
  if (typeof input.nativeResumeHandle !== "string" || input.nativeResumeHandle.trim().length === 0) {
    return {
      eligible: false,
      code: "no_resume_handle",
      reason: "This question does not carry a native resume handle, so it waits for you.",
    }
  }
  return { eligible: true }
}
