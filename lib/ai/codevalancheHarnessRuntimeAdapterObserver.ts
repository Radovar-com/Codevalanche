/** Harness observations have no path to native input or state mutation. */
import {
  CODEVALANCHE_HARNESS_RUNTIME_METADATA,
  CODEVALANCHE_HARNESS_FOLLOW_UP_LEDGER_KEY,
  buildCodevalancheHarnessFollowUpLedgerKey,
  type CodevalancheHarnessFollowUpLedgerObservationGlobal,
  type CodevalancheHarnessFollowUpDispatch,
  type CodevalancheHarnessFollowUpDeliveryEvidence,
} from "./codevalancheHarnessRuntimeAdapterMetadata.ts"

export function hasCodevalancheHarnessNativeFollowUpInputAdapter(harnessId: string | null | undefined): boolean {
  return CODEVALANCHE_HARNESS_RUNTIME_METADATA.some((adapter) => adapter.harnessId === harnessId)
}

/**
 * What the named harness's live-input adapter can carry INTO a running turn,
 * beyond words. Read by the composer (through
 * `resolveCodevalancheComposerFollowUpCapabilityForHarness`) to decide whether
 * a message with files may steer instead of queueing.
 */
export function readCodevalancheHarnessLiveInputExtras(harnessId: string | null | undefined): { readonly steerAttachments: boolean; readonly steerNow: boolean } {
  const adapter = CODEVALANCHE_HARNESS_RUNTIME_METADATA.find((entry) => entry.harnessId === harnessId)
  return { steerAttachments: adapter?.steerAttachments === true, steerNow: adapter?.steerNow === true }
}

export function hasCodevalancheHarnessNativeQuestionResumeAdapter(_harnessId: string | null | undefined): boolean {
  // No shipped adapter currently exposes native question resume.
  return false
}

export function hasCodevalancheHarnessNativeParameterWriter(harnessId: string | null | undefined): boolean {
  return CODEVALANCHE_HARNESS_RUNTIME_METADATA.some((adapter) => adapter.harnessId === harnessId && adapter.hasNativeParameterWriter)
}
/**
 * What the provider can still say about one delivery, WITHOUT delivering.
 *
 * The queued-Steer authority (mandate 12.2) reconciles an unknown outcome from
 * this and nothing else. It is deliberately conservative: only a recorded
 * success is "delivered", only a recorded refusal the harness itself reported
 * is "not_delivered", and everything else -- an in-flight write, an
 * indeterminate one, or a ledger emptied by a restart -- is "unknown". No
 * external provider proves exactly-once, so "unknown" stays a real answer and
 * is never quietly upgraded into either of the other two.
 */
export async function readCodevalancheHarnessFollowUpDeliveryEvidence(input: {
  readonly runId: string
  readonly messageId: string
}): Promise<CodevalancheHarnessFollowUpDeliveryEvidence> {
  const messageId = input.messageId.trim()
  if (!messageId) return { outcome: "unknown", reason: "no_record" }
  const entry = (globalThis as CodevalancheHarnessFollowUpLedgerObservationGlobal)[CODEVALANCHE_HARNESS_FOLLOW_UP_LEDGER_KEY]?.get(
    buildCodevalancheHarnessFollowUpLedgerKey(input.runId, messageId),
  )
  if (!entry) return { outcome: "unknown", reason: "no_record" }
  if (!entry.settled) return { outcome: "unknown", reason: "in_flight" }
  const dispatch = await entry.promise.catch(() =>
    ({ ok: false, error: "delivery_indeterminate" }) as CodevalancheHarnessFollowUpDispatch)
  if (dispatch.ok) return { outcome: "delivered", harnessId: dispatch.harnessId }
  return dispatch.error === "delivery_indeterminate" || dispatch.error === "delivery_failed"
    ? { outcome: "unknown", reason: "indeterminate" }
    : { outcome: "not_delivered", error: dispatch.error }
}

/**
 * Whether any shipped adapter still holds a live input channel for this run.
 *
 * The queued-Steer reconciler uses it to tell "the answer has not arrived yet"
 * from "there is nothing left to ask". A probe that throws is neither: it
 * answers `unknown`, and an unknown liveness never counts as exhaustion.
 */
export async function probeCodevalancheHarnessLiveFollowUpRun(
  runId: string,
): Promise<"live" | "not_live" | "unknown"> {
  let probeFailed = false
  for (const adapter of CODEVALANCHE_HARNESS_RUNTIME_METADATA) {
    try {
      if (await adapter.hasLiveFollowUp(runId)) return "live"
    } catch {
      probeFailed = true
    }
  }
  return probeFailed ? "unknown" : "not_live"
}
