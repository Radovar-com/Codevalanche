import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { hasCurrentCodevalancheStudioNativePermission } from "../codevalancheStudioComposerSubmitGate.ts"
import type { CodevalancheStudioNativePermissionDiscoveryStatus } from "../codevalancheStudioNativePermissionModel.ts"
import type { AgentChatPreviewEvidenceSubmission } from "./agentChatPreviewEvidenceSubmission.ts"

/**
 * THE COMPOSER'S PERMISSION ADMISSION, FOR TURNS THAT DO NOT START IN IT
 * (Lot C — C4).
 *
 * A composer turn is admitted only while the native model's permission profile
 * is current: `hasCurrentCodevalancheStudioNativePermission` keeps its Send
 * button off and refuses its submit entry (`handleRunAgentLoop`) until the
 * profile has been read. The Browser panel's own sends (a viewport capture, a
 * screenshot, "Ask the agent to fix" a preview problem) reached the run through
 * `onSubmitPreviewEvidencePrompt` without that rule: in the web test the
 * capture turn was sent while `/api/codevalanche-desktop/permissions` answered
 * 503 (lane FX, 25 Sep 2026).
 *
 * The same rule now decides those sends. A profile still being read is waited
 * for, a bounded time, the way a person waits for the composer's Send to light
 * up. A profile that could not be read refuses the send in the words of the
 * composer's own permission button, and the panel keeps what it captured, so
 * nothing is lost and the person can send it again.
 */

export type AgentChatNativePermissionAdmissionSnapshot = {
  readonly harnessId: string | null | undefined
  readonly permission: unknown
  readonly discoveryStatus: CodevalancheStudioNativePermissionDiscoveryStatus
  /** The catalog hook's own freshness check, asked at the moment of the decision. */
  readonly isPolicyCurrent: () => boolean
}

/** "checking": still being read, so worth waiting for; "unavailable": waiting will not help. */
export type AgentChatNativePermissionAdmissionState = "admitted" | "checking" | "unavailable"

export type AgentChatNativePermissionAdmissionOutcome = "admitted" | "unavailable" | "still_checking"

/**
 * How long a Browser panel send waits for the profile. Long enough for a cold
 * boot's permission read (a few seconds when the CLI has to be asked); a send
 * never hangs on a read that does not come back.
 */
export const AGENT_CHAT_NATIVE_PERMISSION_ADMISSION_WAIT_MS = 15_000

export function readAgentChatNativePermissionAdmission(
  snapshot: AgentChatNativePermissionAdmissionSnapshot,
): AgentChatNativePermissionAdmissionState {
  if (hasCurrentCodevalancheStudioNativePermission({
    harnessId: snapshot.harnessId,
    permission: snapshot.permission,
    policyReady: snapshot.isPolicyCurrent(),
  })) return "admitted"
  // Not admitted, and it will not become so by waiting: the read failed, or it
  // answered and still yields no profile this harness can run under.
  if (snapshot.discoveryStatus === "error" || snapshot.discoveryStatus === "cached" || snapshot.discoveryStatus === "ready") {
    return "unavailable"
  }
  return "checking"
}

/**
 * Resolves as soon as the admission is decided, or with "still_checking" once
 * `timeoutMs` has passed. `subscribe` is told about every change of the
 * snapshot `read` looks at; the waiter re-reads on each one.
 */
export function waitForAgentChatNativePermissionAdmission(input: {
  readonly read: () => AgentChatNativePermissionAdmissionState
  readonly subscribe: (listener: () => void) => () => void
  readonly timeoutMs?: number
  readonly setTimer?: (callback: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}): Promise<AgentChatNativePermissionAdmissionOutcome> {
  const first = input.read()
  if (first !== "checking") return Promise.resolve(first)
  const setTimer = input.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer = input.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  return new Promise((resolve) => {
    let settled = false
    let timer: unknown = null
    let unsubscribe: () => void = () => undefined
    const settle = (outcome: AgentChatNativePermissionAdmissionOutcome) => {
      if (settled) return
      settled = true
      unsubscribe()
      if (timer !== null) clearTimer(timer)
      resolve(outcome)
    }
    unsubscribe = input.subscribe(() => {
      const state = input.read()
      if (state !== "checking") settle(state)
    })
    timer = setTimer(() => {
      const state = input.read()
      settle(state === "checking" ? "still_checking" : state)
    }, Math.max(0, input.timeoutMs ?? AGENT_CHAT_NATIVE_PERMISSION_ADMISSION_WAIT_MS))
    // A change that landed between the first read and the subscription.
    const state = input.read()
    if (state !== "checking") settle(state)
  })
}

/** A tiny change signal: the container notifies after every commit, waiters listen. */
export function createAgentChatNativePermissionAdmissionSignal() {
  const listeners = new Set<() => void>()
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    notify(): void {
      for (const listener of [...listeners]) listener()
    },
  }
}

/**
 * The refusal of a Browser panel send whose permission profile is not current:
 * said in the chat column (`setError`) and carried on the verdict, because the
 * chat column is hidden while the side panel is expanded and the panel shows
 * the same sentence in its own notice.
 */
export function refuseAgentChatPreviewEvidenceForPermission(input: {
  readonly state: "checking" | "unavailable"
  readonly setError: (message: string | null) => void
}): AgentChatPreviewEvidenceSubmission {
  const message = input.state === "checking"
    ? studioT("studio.previewAnnotation.turn.permissionStillChecking")
    : studioT("studio.previewAnnotation.turn.permissionUnavailable")
  input.setError(message)
  return {
    accepted: false,
    reason: input.state === "checking" ? "permission_still_checking" : "permission_unavailable",
    message,
  }
}
