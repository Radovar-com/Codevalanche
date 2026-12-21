import type { CodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjection.ts"
import type { StudioChatState } from "@/app/studio/_state/studioReducer"
import type { StudioActiveRunRegistry } from "./useStudioRunController.ts"
import { shouldPollCodevalancheDesktopAgentProjection } from "./codevalancheDesktopAgentRunStorage.ts"
import { hasCodevalancheAgentRunStatusCapability, readCodevalancheAgentStudioLifecycleStatus, type CodevalancheAgentRunTableStatus } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"

/**
 * THE one answer to "is this conversation running a run right now".
 *
 * Three independent things knew part of the answer, and call sites combined
 * DIFFERENT SUBSETS of them:
 *
 *   optimisticLocal    the reducer's `chat.isRunningAgent` — set on submit,
 *                      cleared on stop/finish. Local, optimistic, and lost on
 *                      reload.
 *   inFlightRequest    `activeStudioRunRegistry.isActive(conversationKey)` — a
 *                      module-level registry of live AbortControllers. Survives
 *                      a remount, but not a reload, and is empty for a run this
 *                      client did not start.
 *   desktopProjection  the desktop's DURABLE status. The only one that survives
 *                      a reload, a relaunch, or a run started from the phone.
 *
 * The drift was not the OR — it was that the polling site OR'd the projection in
 * and the site feeding the composer did not. So after a reload, with a run still
 * executing on the desktop, the poller correctly kept polling while the composer
 * read idle: the user could type and submit a second run into a conversation
 * that was already busy, and Stop had nothing to stop because the UI did not
 * believe anything was running.
 *
 * `source` is returned because these are not interchangeable. Knowing WHICH
 * authority claims the run is active is what tells an operator whether they are
 * looking at a live desktop run, a request this tab owns, or a stale optimistic
 * flag — and a bare boolean cannot express that.
 */

type AgentChatRunActivitySource =
  | "desktop_projection"
  | "running_work"
  | "in_flight_request"
  | "optimistic_local"
  | "idle"

export type AgentChatRunActivity = {
  readonly isRunning: boolean
  readonly source: AgentChatRunActivitySource
}

export type AgentChatRunningWorkReceipt = Readonly<{ runId: string | null }>

/**
 * A LOADED engine receipt ends a stale local flag or projection, never a request this tab still
 * owns: the stream reports a run up to a poll later than the run starts (and a desktop agent run
 * may never be listed while its request is open), and reading that gap as idle took Stop off the
 * composer for the whole run and put voice mode's start button in its place (Maintainer, 1.1.78).
 * A null receipt is a stream that has not loaded (no cursor yet, an error): it says nothing, so
 * the caller falls back to the projection and the local flags.
 */
function resolveRunningWorkActivity(
  receipt: AgentChatRunningWorkReceipt,
  inFlightRequest: boolean,
): AgentChatRunActivity {
  if (receipt.runId) return { isRunning: true, source: "running_work" }
  if (inFlightRequest) return { isRunning: true, source: "in_flight_request" }
  return { isRunning: false, source: "idle" }
}

export function resolveAgentChatRunActivity(input: {
  readonly optimisticLocal: boolean
  readonly inFlightRequest: boolean
  readonly inFlightRunId?: string | null
  readonly desktopProjection: CodevalancheAgentStudioProjection | null
  readonly runningWorkReceipt?: AgentChatRunningWorkReceipt | null
}): AgentChatRunActivity {
  if (input.runningWorkReceipt) {
    return resolveRunningWorkActivity(input.runningWorkReceipt, input.inFlightRequest)
  }
  // Durable truth first. A projection that says the run is alive outranks a
  // local flag that says otherwise, because the local flag is the one that gets
  // lost — on reload, on relaunch, and for a run this client never started.
  if (shouldPollCodevalancheDesktopAgentProjection(input.desktopProjection)) {
    return { isRunning: true, source: "desktop_projection" }
  }
  // The engine's terminal state wins until a different request owns the turn.
  if (input.desktopProjection?.runId && (!input.inFlightRequest || input.desktopProjection.runId === input.inFlightRunId)
    && hasCodevalancheAgentRunStatusCapability(readCodevalancheAgentStudioLifecycleStatus(input.desktopProjection), "terminal")) {
    return { isRunning: false, source: "idle" }
  }
  // A request this tab owns, before the desktop has published a projection for
  // it. Dropping this would make the composer idle for the whole gap between
  // submit and the first projection.
  if (input.inFlightRequest) return { isRunning: true, source: "in_flight_request" }
  if (input.optimisticLocal) return { isRunning: true, source: "optimistic_local" }
  return { isRunning: false, source: "idle" }
}

export type AgentChatComposerRunTarget = { isRunning: boolean; runId: string | null; finishing?: true }

/** Read the scoped native run when the composer sends or retargets a message. */
export function createAgentChatWorkingRunReader(input: {
  conversationKey: string
  isCurrent: () => boolean
  readPendingHandoffRunId: () => string | null
  activeStudioRunRegistry: Pick<StudioActiveRunRegistry, "isActive" | "getServerRunId">
  getConversationChatState: (conversationKey: string) => Pick<StudioChatState, "isRunningAgent">
  readDesktopAgentProjection: (conversationKey: string) => CodevalancheAgentStudioProjection | null
  readRunningWorkReceipt?: () => AgentChatRunningWorkReceipt | null
}): (purpose?: "submit") => AgentChatComposerRunTarget {
  const { conversationKey, activeStudioRunRegistry } = input
  return (purpose) => {
    if (!input.isCurrent()) return { isRunning: false, runId: null }
    const handoffPending = Boolean(input.readPendingHandoffRunId())
    const inFlightRequest = activeStudioRunRegistry.isActive(conversationKey)
    const inFlightRunId = activeStudioRunRegistry.getServerRunId(conversationKey)
    const receipt = input.readRunningWorkReceipt?.() ?? null
    if (receipt) {
      // The native finish can arrive before the list removes this run. Only a
      // matching native verdict can retire a listed target at send time. Stop
      // and other controls still read the original receipt.
      if (purpose === "submit" && receipt.runId && !handoffPending) {
        const projection = input.readDesktopAgentProjection(conversationKey)
        if (projection?.runId === receipt.runId && projection.nativeRunStatus === "finished") {
          if (!inFlightRequest) return { isRunning: false, runId: null }
          // A successor without its own receipt still needs the starting wait.
          return inFlightRunId === receipt.runId
            ? { isRunning: true, runId: null, finishing: true }
            : { isRunning: true, runId: null }
        }
      }
      const activity = resolveRunningWorkActivity(receipt, inFlightRequest)
      return { isRunning: activity.isRunning, runId: handoffPending ? null : receipt.runId }
    }
    const desktopProjection = handoffPending ? null : input.readDesktopAgentProjection(conversationKey)
    const activity = resolveAgentChatRunActivity({
      optimisticLocal: input.getConversationChatState(conversationKey).isRunningAgent,
      inFlightRequest, inFlightRunId, desktopProjection,
    })
    if (!activity.isRunning || handoffPending) return { isRunning: activity.isRunning, runId: null }
    // An unadmitted request has no target yet. A legacy presentation cannot replace a local receipt.
    const waitsForLocalRun = inFlightRequest && (!inFlightRunId || !desktopProjection?.nativeRunStatus)
    const runId = activity.source === "desktop_projection" && !waitsForLocalRun ? desktopProjection?.runId ?? null
      : inFlightRequest ? inFlightRunId : null
    return { isRunning: true, runId }
  }
}

/**
 * Did this run just SETTLE -- reach an end the server may have written a turn
 * for?
 *
 * The run lifecycle refreshes the route when a run it is DRIVING completes,
 * because the server holds assistant text the stream never delivered. A run
 * this view only WATCHES -- one re-entered from another conversation, one
 * stopped from the Running panel, one the queue claimed -- has no lifecycle
 * here, so the projection poll is its only witness. Without this the persisted
 * transcript was right and the mounted view stayed stale until an unrelated
 * navigation refetched it (registry H96, measured on the installed 0.2.7776:
 * a stopped run and a 17 s queued run both left the on-screen conversation
 * showing the prompt and nothing after it).
 *
 * `interrupted` is deliberately absent: the reattachment planner still follows
 * it, so it is a run that continues, not one that ended.
 */
export function didCodevalancheDesktopAgentRunSettle(
  previousStatus: CodevalancheAgentRunTableStatus | null | undefined,
  nextStatus: CodevalancheAgentRunTableStatus | null | undefined,
): boolean {
  if (!nextStatus || previousStatus === nextStatus) return false
  return hasCodevalancheAgentRunStatusCapability(nextStatus, "terminal")
}

/**
 * Whether this view keeps reading the desktop run it shows (`useAgentChatRunObservation`).
 *
 * COR-Y round 2 (repetiție 1.1.78.6 r2, worker "Export" stopped): the running-work stream drops a
 * run the moment it ends, which turns the composer idle, and that used to end the read too. The
 * last read had seen the Stop (`cancel_requested`), so the live row stayed on "Canceling 0s" under
 * the answer "The run was stopped…" forever. A projection that still says the run is live is read
 * until the engine's own end of it is in: only that read moves it to `cancelled`.
 */
export function shouldAgentChatObserveDesktopRun(input: {
  readonly runId: string
  readonly pendingObservation: boolean
  readonly pendingHandoff: boolean
  readonly isRunning: boolean
  readonly projection: CodevalancheAgentStudioProjection | null
  readonly ownedRunId: string | null | undefined
  readonly opening: boolean
}): boolean {
  if (!input.runId || input.opening || input.ownedRunId === input.runId) return false
  if (input.pendingObservation) return true
  if (input.pendingHandoff) return false
  return input.isRunning
    || (input.projection?.runId === input.runId && shouldPollCodevalancheDesktopAgentProjection(input.projection))
}
