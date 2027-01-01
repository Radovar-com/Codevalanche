/** Harness observations have no path to native input or state mutation. */
import {
  CODEVALANCHE_HARNESS_RUNTIME_METADATA,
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
  return { steerAttachments: adapter?.steerAttachments ?? false, steerNow: adapter?.steerNow ?? false }
}

/** Whether this harness can read a sent message at once, or give it back unread, while it works (`send_now`, `take_back`). */
export function hasCodevalancheHarnessUnreadMessageControls(harnessId: string | null | undefined): boolean {
  return harnessId === "claude-code"
}

export function hasCodevalancheHarnessNativeQuestionResumeAdapter(_harnessId: string | null | undefined): boolean {
  // No shipped adapter currently exposes native question resume.
  return false
}

export function hasCodevalancheHarnessNativeParameterWriter(harnessId: string | null | undefined): boolean {
  return CODEVALANCHE_HARNESS_RUNTIME_METADATA.some((adapter) => adapter.harnessId === harnessId && adapter.hasNativeParameterWriter)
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
