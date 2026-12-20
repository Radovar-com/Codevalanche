import type { CodevalancheAgentEventKind } from "./codevalancheAgentEventKindTypes.ts"

/**
 * The closed set of kernel event kinds, as a RUNTIME value with the type derived
 * from it — the same shape run-os already uses for CODEVALANCHE_RUN_EVENT_KINDS.
 *
 * It lives in its own leaf module, importing nothing. Both the kernel barrel and
 * the log validator need it at module-eval time, and putting it in the barrel
 * made that a cycle: the validator read the list before the kernel had finished
 * initialising and every agent test file died on a TDZ ReferenceError.
 *
 * It was a bare type union, so nothing could ask at runtime whether a kind read
 * off disk was one this build knows. The reducer therefore could not tell an
 * event from a newer build apart from one of the five known kinds that
 * legitimately fold to no state change, and dropped both in silence.
 */
export const CODEVALANCHE_AGENT_EVENT_KINDS = [
  "project.created",
  "project.transition",
  "run.started",
  "run.checkpointed",
  "run.cancel.requested",
  "run.recovery.decision",
  "run.finished",
  "run.failed",
  "run.cancelled",
  "plan.proposed",
  "tool.requested",
  "tool.started",
  "tool.provider_entered",
  "tool.stdout",
  "tool.stderr",
  "tool.exited",
  "tool.resolved",
  "tool.failed",
  "user_question.requested",
  "user_question.answered",
  "user_question.resume_started",
  "user_question.cancelled",
  "user_question.timed_out",
  "approval.requested",
  "approval.granted",
  "approval.rejected",
  "approval.batched",
  "evidence.added",
  "budget.updated",
  "claim.waived",
  "lease.takeover",
  "authority.denied",
  "external_diff.decision_requested",
  "external_diff.decided",
] as const satisfies readonly CodevalancheAgentEventKind[]

export type { CodevalancheAgentEventKind }

// The list and the type must name exactly the same kinds.
const EVENT_KINDS_COVER_THE_TYPE: [Exclude<CodevalancheAgentEventKind, (typeof CODEVALANCHE_AGENT_EVENT_KINDS)[number]>] extends [never] ? true : never = true
void EVENT_KINDS_COVER_THE_TYPE
