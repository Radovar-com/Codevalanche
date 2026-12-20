import type { CodevalancheAgentEvent } from "../../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheProjectsActionChange } from "../../../../lib/projects/codevalancheProjectsActionChanges.ts"
import { observeCodevalancheAgentRunStream } from "../../../../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import {
  restoreCodevalancheAgentStudioRunSince,
  type CodevalancheAgentStudioRestoreResult,
} from "../../../../lib/agent/codevalancheAgentStudioClient.ts"
import type { CodevalancheAgentStudioRunEventLedger } from "../../../../lib/agent/codevalancheAgentStudioRunLedger.ts"
import {
  resetAgentChatHarnessTelemetryForRun,
  type AgentChatHarnessTelemetry,
} from "./agentChatRunEventHandlers.ts"

/**
 * Lot C — C7 (RC-5): what a watched run's logic (`agentChatWatchedRunLive.ts`)
 * is wired to in the Studio -- the network and the conversation's run telemetry.
 */

/**
 * The watching view's periodic read: the run's state and the events after the
 * ledger. `isCurrent` is the reading view's own life: an answer that lands
 * after it ended leaves the ledger as it was (see `restoreCodevalancheAgentStudioRunSince`).
 * E1 (F01): with nothing new, it asks for the run's control instead of the
 * whole state again (`controlAtHead`). P3: in bounded pages (`pageEvents`): an
 * event too large for a page is applied only once its exact bytes are read.
 */
export function readAgentChatWatchedRun(input: {
  ledger: CodevalancheAgentStudioRunEventLedger
  onNewEvents: (events: readonly CodevalancheAgentEvent[]) => void
  isCurrent?: () => boolean
  signal?: AbortSignal
}): Promise<CodevalancheAgentStudioRestoreResult> {
  return restoreCodevalancheAgentStudioRunSince({
    ledger: input.ledger, onNewEvents: input.onNewEvents,
    ...(input.isCurrent ? { isCurrent: input.isCurrent } : {}),
    signal: input.signal,
    controlAtHead: true,
    pageEvents: {},
  })
}

/** One live attachment to a watched run, from a cursor (see `startAgentChatWatchedRunLive`). */
export function observeAgentChatWatchedRun(runId: string, onProjectsAction?: (change: CodevalancheProjectsActionChange) => void) {
  return (afterSeq: number, onEvent: (event: CodevalancheAgentEvent) => void, signal: AbortSignal) =>
    observeCodevalancheAgentRunStream(runId, { afterSeq, onEvent, signal, ...(onProjectsAction ? { onProjectsAction } : {}) })
}

/**
 * Before a watched run is drawn from its first event again: the conversation's
 * run telemetry (item seam, working label, waiting and rate) starts over, as it
 * does for a new run; the steers the person sent stay.
 */
export function resetAgentChatWatchedRunTelemetry(
  telemetry: AgentChatHarnessTelemetry | undefined,
  runId: string,
): void {
  if (telemetry) resetAgentChatHarnessTelemetryForRun(telemetry, runId)
}
