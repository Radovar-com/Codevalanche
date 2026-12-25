import type { CodevalancheHarnessId } from "./codevalancheHarnessRegistry.ts"
import { hasClaudeCliLiveInput, hasCodexCliLiveInput } from "../desktop/codevalancheCliLiveInputObserver.ts"

type CodevalancheHarnessNativeFollowUpError =
  | "run_not_live"
  | "message_empty"
  | "message_identity_required"
  | "message_identity_conflict"
  | "stdin_closed"
  | "turn_rejected"
  | "delivery_indeterminate"
  | "delivery_failed"
  /** The live run's harness takes words only; the files stay with the message. */
  | "attachments_unsupported"
  /** A file could not be resolved, verified or read for delivery; nothing was written. */
  | "attachments_refused"
  /** The live run's harness has no stop-and-redirect: the message can still steer or queue. */
  | "steer_now_unsupported"


export type CodevalancheHarnessFollowUpDispatch =
  | { readonly ok: true; readonly harnessId: CodevalancheHarnessId }
  | { readonly ok: false; readonly error: CodevalancheHarnessNativeFollowUpError }

type CodevalancheHarnessFollowUpLedgerEntry = {
  readonly message: string
  /** The attached files' ids: the same id with other files is another message. */
  readonly materialsKey?: string
  readonly promise: Promise<CodevalancheHarnessFollowUpDispatch>
  settled: boolean
}

export type CodevalancheHarnessFollowUpDeliveryEvidence =
  | { readonly outcome: "delivered"; readonly harnessId: CodevalancheHarnessId }
  | { readonly outcome: "not_delivered"; readonly error: CodevalancheHarnessNativeFollowUpError }
  | { readonly outcome: "unknown"; readonly reason: "in_flight" | "no_record" | "indeterminate" }

export const CODEVALANCHE_HARNESS_FOLLOW_UP_LEDGER_KEY = "__codevalancheHarnessFollowUpLedgerV1" as const
export type CodevalancheHarnessFollowUpLedgerObservationGlobal = typeof globalThis & {
  [CODEVALANCHE_HARNESS_FOLLOW_UP_LEDGER_KEY]?: ReadonlyMap<string, Readonly<CodevalancheHarnessFollowUpLedgerEntry>>
}

/**
 * Shipped read capabilities; registry declarations alone cannot advertise an operation.
 * `steerAttachments`: a steered message may carry the person's files.
 * `steerNow`: stop and redirect (Esc + message) in one operation.
 *
 * Both say what the native engine delivers TODAY, not what the harness could
 * take: its steer route (`http/runs/controls.rs`) refuses files and mode "now"
 * for every harness. So a message with files waits in the queue with them, and
 * Stop with words in the box only stops and leaves the words there.
 * RETIRED HERE: both were true for Claude Code and Codex. The refusal carries
 * no receipt, so the message stayed "Not confirmed yet." for good, and Stop
 * never stopped the run. Turn one on only together with the engine's delivery.
 */
export const CODEVALANCHE_HARNESS_RUNTIME_METADATA = Object.freeze([
  Object.freeze({ harnessId: "claude-code", hasLiveFollowUp: hasClaudeCliLiveInput, hasNativeParameterWriter: false, steerAttachments: false, steerNow: false }),
  Object.freeze({ harnessId: "codex", hasLiveFollowUp: hasCodexCliLiveInput, hasNativeParameterWriter: true, steerAttachments: false, steerNow: false }),
  // Pi's `steer` takes words (images only, no other files) and has no stop-and-redirect of its own.
  // Its live input is held by the native runtime, never by this process.
  Object.freeze({ harnessId: "pi", hasLiveFollowUp: (_runId: string) => false, hasNativeParameterWriter: false, steerAttachments: false, steerNow: false }),
] as const)

export function buildCodevalancheHarnessFollowUpLedgerKey(runId: string, messageId: string): string {
  return `${runId}\u0000${messageId}`
}
