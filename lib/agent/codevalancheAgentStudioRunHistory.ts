import type {
  CodevalancheAgentEvent,
  CodevalancheAgentRunStartedPayload,
  CodevalancheAgentRunState,
} from "./codevalancheAgentPlatformKernel.ts"
import {
  CODEVALANCHE_AGENT_RUN_STOPPED_WHEN_APP_CLOSED_REASON,
  findPendingRemoteApproval,
  wasCodevalancheAgentRunStoppedWhenAppClosed,
} from "./codevalancheAgentStudioRunHistorySignals.ts"
import { resolveCodevalancheAgentRunHistoryDurationMs } from "./codevalancheAgentRunHistoryDuration.ts"
import {
  buildExternalDiffPreview,
  findLatestExternalAgentToolCall,
} from "./codevalancheAgentStudioProjectionExternalPreview.ts"
import type {
  CodevalancheAgentStudioProjectionStatus,
  CodevalancheAgentStudioExternalDiffPreview,
  CodevalancheAgentStudioRemoteApproval,
  CodevalancheAgentStudioExternalDiffDecision,
  CodevalancheAgentStudioProofCard,
  CodevalancheAgentStudioRunHistoryItem,
} from "./codevalancheAgentStudioProjectionTypes.ts"
import {
  buildCodevalancheAgentStudioProofCard,
  findLatestExternalDiffDecision,
  buildExternalDiffDecisionPreview,
} from "./codevalancheAgentStudioProofCard.ts"
import { readEngineLabelFromState } from "./codevalancheAgentStudioEngineProjection.ts"
import { readCodevalancheRunTasks } from "./codevalancheConversationTasks.ts"
import { readCodevalancheAgentRunStatusCapabilities } from "./codevalancheAgentRunStatusTable.ts"
export { CODEVALANCHE_AGENT_RUN_STOPPED_WHEN_APP_CLOSED_REASON, findPendingRemoteApproval, wasCodevalancheAgentRunStoppedWhenAppClosed }

/**
 * The version of the ROW derivation below.
 *
 * A cache that remembers a row has to be able to tell a row this build produced
 * from one an earlier build produced, because a change to any field's
 * derivation makes the remembered value wrong while the run's own revision --
 * its event count and its last seq -- has not moved by a byte. Bump it whenever
 * a field in `CodevalancheAgentStudioRunHistoryItem` changes how it is derived,
 * gains a field, or loses one. It is deliberately not a hash of this file: a
 * comment edit must not throw away every remembered row.
 */
export const CODEVALANCHE_AGENT_STUDIO_RUN_HISTORY_ROW_VERSION = "history-row/3"

export type CodevalancheAgentStudioRunHistoryRow = {
  item: CodevalancheAgentStudioRunHistoryItem
  /**
   * The capability ids the run used. The history surface filters on this and
   * the row itself does not show it, so it travels beside the row rather than
   * inside it.
   */
  capabilityIds: string[]
}

/**
 * ONE run's history row, and nothing else.
 *
 * WHY THIS EXISTS (mandate 12.3). A history page used to be built by running the
 * FULL studio projection for every selected run. That projection builds the
 * timeline, the message parts, the child activity and the plan -- four more
 * passes over the run's events, each allocating a presentation object per event
 * -- and the row shows none of them. Measured on a 40-run fixture: 2149 reads of
 * an event payload for 278 events, against 318 for the same rows derived here.
 *
 * WHAT IT MUST NOT BECOME. A second opinion about a field. Every value below is
 * produced by the same helper the full projection calls, with the same inputs,
 * so the two cannot drift into disagreeing; the parity test compares this row
 * field by field against `buildCodevalancheAgentStudioProjection` and fails if a
 * shortcut is taken here. Redaction, the proof card, the diff decision and the
 * status ladder are all the existing functions.
 *
 * The events are sorted by `seq` here, exactly as the grouping form did, so a
 * caller may hand over a run's events in journal order.
 *
 * P09 P8 ("two brains"): the run's state is the ENGINE's state at the journal
 * head, never a replay of the journal in this process. A caller without that
 * state -- or with the state of another run -- gets null: the row is unknown
 * here and is read from the engine's history list (`/runs`, built by the
 * engine's own reducer, with `nativeRunStatus`), not recomputed from events.
 */
export function buildCodevalancheAgentStudioRunHistoryRow(
  runEvents: readonly CodevalancheAgentEvent[],
  stateAtHead?: CodevalancheAgentRunState | null,
): CodevalancheAgentStudioRunHistoryRow | null {
  const sorted = [...runEvents].sort((left, right) => left.seq - right.seq)
  const first = sorted[0]
  if (!first) return null
  if (!stateAtHead || stateAtHead.runId !== first.runId) return null
  const state = stateAtHead
  const externalTool = findLatestExternalAgentToolCall(state.toolCalls)
  const externalDiff = externalTool ? buildExternalDiffPreview(externalTool, state.evidence) : null
  const externalDiffDecision = externalDiff
    ? buildExternalDiffDecisionPreview(findLatestExternalDiffDecision(state.externalDiffDecisions, externalDiff))
    : null
  const pendingRemoteApproval = findPendingRemoteApproval(state, sorted)
  const runningExternalToolCallId =
    externalTool && (externalTool.status === "requested" || externalTool.status === "running")
      ? externalTool.toolCallId
      : null
  const status = projectStudioStatus({
    state,
    pendingRemoteApproval,
    externalDiff,
    externalDiffDecision,
    runningExternalToolCallId,
  })
  const proofCard = buildCodevalancheAgentStudioProofCard({ state, externalDiff, externalDiffDecision })
  const workspace = state.workspace ?? (first.kind === "run.started" && first.payloadV === 1
    ? (first.payload as CodevalancheAgentRunStartedPayload | null)?.workspace
    : null)
  const workspaceRootRef = workspace?.rootRef || null
  const last = sorted[sorted.length - 1]
  const tasks = readCodevalancheRunTasks(sorted)
  return {
    capabilityIds: state.toolCalls.map((toolCall) => toolCall.capabilityId),
    item: {
      runId: first.runId,
      status,
      summary: summarizeCodevalancheAgentStudioProjectionStatus(status, externalDiff, proofCard, externalDiffDecision, {
        stoppedWhenCodevalancheClosed: status === "cancelled" && wasCodevalancheAgentRunStoppedWhenAppClosed(state),
      }),
      durationMs: resolveCodevalancheAgentRunHistoryDurationMs(sorted, state),
      workspaceId: workspace?.id || null,
      conversationId: workspace?.conversationId || null,
      workspaceRoot: resolveCodevalancheAgentStudioWorkspaceRootFromRef(workspaceRootRef),
      workspaceRootRef,
      engineLabel: readEngineLabelFromState(state),
      proofCardStatus: proofCard.status,
      proofVerified: isCodevalancheAgentStudioProofCardVerified(proofCard),
      proofClaimCounts: countCodevalancheAgentStudioProofClaims(proofCard),
      changedPathCount: externalDiffDecision?.changedPaths.length || externalDiff?.changedPaths.length || 0,
      diffDecisionResult: externalDiffDecision?.result || null,
      eventCount: sorted.length,
      lastSeq: last?.seq || 0,
      lastTs: last?.ts || "",
      // f64: the run's task list, only when it published one.
      ...(tasks ? { tasks } : {}),
    },
  }
}

/** Whether a row survives the two filters the history surface applies. */
export function matchesCodevalancheAgentStudioRunHistoryFilters(
  row: CodevalancheAgentStudioRunHistoryRow,
  input: { workspaceRoot?: string | null; capabilityId?: string | null } = {},
): boolean {
  const workspaceRootFilter = normalizeCodevalancheAgentStudioWorkspaceRoot(input.workspaceRoot || null)
  const capabilityIdFilter = input.capabilityId?.trim() || ""
  return (
    (!workspaceRootFilter
      || normalizeCodevalancheAgentStudioWorkspaceRoot(row.item.workspaceRoot) === workspaceRootFilter)
    && (!capabilityIdFilter || row.capabilityIds.includes(capabilityIdFilter))
  )
}

/** The order the history surface shows: the newest committed event first. */
export function compareCodevalancheAgentStudioRunHistoryItems(
  left: CodevalancheAgentStudioRunHistoryItem,
  right: CodevalancheAgentStudioRunHistoryItem,
): number {
  return right.lastTs.localeCompare(left.lastTs) || right.lastSeq - left.lastSeq
}

/**
 * The whole-journal form, kept for the callers that hand over a flat log.
 *
 * It groups, derives one row per run through the function above and applies the
 * same two filters, so it cannot disagree with the per-run path a scoped read
 * takes. Each run's state at head comes from `readStateAtHead` (the engine's
 * read); a run it has no state for has no row here (P09 P8).
 */
export function buildCodevalancheAgentStudioRunHistory(
  events: CodevalancheAgentEvent[],
  input: {
    workspaceRoot?: string | null
    capabilityId?: string | null
    readStateAtHead?: (runId: string) => CodevalancheAgentRunState | null | undefined
  } = {},
): CodevalancheAgentStudioRunHistoryItem[] {
  const byRun = new Map<string, CodevalancheAgentEvent[]>()
  for (const event of events) {
    if (!event.runId) continue
    const runEvents = byRun.get(event.runId) || []
    runEvents.push(event)
    byRun.set(event.runId, runEvents)
  }
  const rows: CodevalancheAgentStudioRunHistoryItem[] = []
  for (const [runId, runEvents] of byRun) {
    const row = buildCodevalancheAgentStudioRunHistoryRow(runEvents, input.readStateAtHead?.(runId))
    if (row && matchesCodevalancheAgentStudioRunHistoryFilters(row, input)) rows.push(row.item)
  }
  return rows.sort(compareCodevalancheAgentStudioRunHistoryItems)
}

/**
 * P09 P7: the status the Studio SHOWS for a run -- display only.
 *
 * `state` is always the engine's (its journal read, the Send stream's receipt
 * and `run_state` / `run_decisions` frames, the history's state at head). The
 * Studio may name the moment in its own words -- a remote approval, an
 * external agent at work, a diff ready or decided -- but the lifecycle of what
 * it shows is the row of the engine's status: the same `outcome`, `terminal`
 * and `acceptsStop` (`codevalancheAgentRunStatusTable.ts`). A sub-status whose
 * row disagrees (a diff "decided" under a run the engine still runs, an
 * approval card under a finished run) is not shown; the engine's status is.
 */
export function projectStudioStatus(input: {
  state: Pick<CodevalancheAgentRunState, "runId" | "status">
  pendingRemoteApproval: CodevalancheAgentStudioRemoteApproval | null
  externalDiff: CodevalancheAgentStudioExternalDiffPreview | null
  externalDiffDecision: CodevalancheAgentStudioExternalDiffDecision | null
  runningExternalToolCallId: string | null
}): CodevalancheAgentStudioProjectionStatus {
  const native = input.state.status
  const shown = nameStudioMoment(input)
  // A status no row names (a newer engine's) has no lifecycle to keep: the Studio names the moment.
  if (!readCodevalancheAgentRunStatusCapabilities(native) || sameLifecycle(shown, native)) return shown
  // The engine-only local approval is drawn as `running` with its approval card.
  return native === "waiting_approval" ? "running" : native
}

function nameStudioMoment(input: Parameters<typeof projectStudioStatus>[0]): CodevalancheAgentStudioProjectionStatus {
  if (input.state.status === "failed") return "failed"
  if (input.state.status === "interrupted") return "interrupted"
  if (input.state.status === "cancelled") return "cancelled"
  if (input.state.status === "cancel_requested") return "cancel_requested"
  if (input.pendingRemoteApproval) return "waiting_remote_approval"
  if (input.state.status === "waiting_user_input") return "waiting_user_input"
  if (input.runningExternalToolCallId) return "running_external_agent"
  if (input.externalDiffDecision?.result) return "external_diff_decided"
  if (input.externalDiff) return "external_diff_ready"
  if (input.state.status === "finished") return "finished"
  if (!input.state.runId || input.state.status === "idle") return "idle"
  return "running"
}

function sameLifecycle(shown: string, native: string): boolean {
  const a = readCodevalancheAgentRunStatusCapabilities(shown)
  const b = readCodevalancheAgentRunStatusCapabilities(native)
  return !!a && !!b && a.outcome === b.outcome && a.terminal === b.terminal && a.acceptsStop === b.acceptsStop
}

/**
 * H97: the reason recorded on the `run.cancel.requested` that the startup
 * settlement writes for a run whose worker died with an earlier copy of the app
 * and that has been silent for more than a day
 * (`lib/codevalanche/recovery/startupInterruptedRunReconciliation.ts`).
 *
 * It lives HERE because this module owns the sentence the reason turns into:
 * the startup settlement writes it, and this projection and the desktop
 * transcript read it -- one spelling for all three.
 */

/** The one sentence history shows for such a run. Plain words, no code. */
export const CODEVALANCHE_AGENT_RUN_STOPPED_WHEN_APP_CLOSED_SUMMARY = "Stopped when Codevalanche closed."

/**
 * True when the run's stop was the startup settlement's, not a person's.
 *
 * Read from the journal, not the reduced state: the state keeps only THAT a
 * cancel was requested, and widening the kernel state for one sentence would
 * move every pinned replay in the tree. The validator allows one cancel request
 * per run, so the first one found is the only one there is.
 *
 * No history-row version bump: before this build no run can carry this reason,
 * so every row an earlier build remembered is derived exactly as before, and a
 * row for a run that DOES carry it is new -- its event count moved.
 */
export function summarizeCodevalancheAgentStudioProjectionStatus(
  status: CodevalancheAgentStudioProjectionStatus,
  diff: CodevalancheAgentStudioExternalDiffPreview | null,
  proofCard: CodevalancheAgentStudioProofCard,
  externalDiffDecision?: CodevalancheAgentStudioExternalDiffDecision | null,
  options: { stoppedWhenCodevalancheClosed?: boolean } = {},
): string {
  if (status === "cancelled" && options.stoppedWhenCodevalancheClosed) {
    return CODEVALANCHE_AGENT_RUN_STOPPED_WHEN_APP_CLOSED_SUMMARY
  }
  if (status === "waiting_remote_approval") return "Codevalanche needs permission to continue."
  if (status === "waiting_user_input") return "Codevalanche needs your answer to continue."
  if (status === "interrupted") return "Run interrupted. The last action needs verification before it is repeated."
  // P09 P7: while the engine says the run works or finished, its diff is still
  // what the person reads, though the status keeps the engine's lifecycle.
  const diffMoment = Boolean(diff) && (status === "running" || status === "finished")
  if (status === "external_diff_decided" || (diffMoment && externalDiffDecision?.result)) {
    return externalDiffDecision
      ? summarizeCodevalancheAgentStudioExternalDiffDecision(externalDiffDecision)
      : "Change review decision was recorded."
  }
  if (status === "external_diff_ready" || diffMoment) {
    const count = diff?.changedPaths.length || 0
    return count === 1
      ? "Codevalanche proposed 1 file change. Verify first."
      : `Codevalanche proposed ${count} file changes. Verify first.`
  }
  if (status === "failed") return "Run failed."
  if (status === "cancelled") return "Run was cancelled."
  if (status === "cancel_requested") return "Run is cancelling."
  if (status === "finished") {
    if (proofCard.status === "verified") return "Run finished with verified proof."
    if (proofCard.status === "failed") return "Run finished but proof failed."
    return "Run finished; proof is incomplete."
  }
  if (status === "idle") return "No run is active."
  return "Run is active."
}

function summarizeCodevalancheAgentStudioExternalDiffDecision(
  decision: CodevalancheAgentStudioExternalDiffDecision,
): string {
  if (decision.result === "applied") return "Proposed changes were applied to the workspace."
  if (decision.result === "rejected") {
    return decision.disposedSandbox
      ? "Proposed changes were rejected and the sandbox was discarded."
      : "Proposed changes were rejected."
  }
  if (decision.result === "cancelled") {
    return decision.disposedSandbox
      ? "Change review was cancelled and the sandbox was discarded."
      : "Change review was cancelled."
  }
  if (decision.result === "blocked") return "Applying proposed changes was blocked."
  if (decision.result === "failed") return "Change review failed."
  return "Change review decision was recorded."
}

export function resolveCodevalancheAgentStudioWorkspaceRootFromRef(rootRef: string | null): string | null {
  if (!rootRef?.startsWith("local:")) return null
  const root = rootRef.slice("local:".length).trim()
  return root || null
}

export function normalizeCodevalancheAgentStudioWorkspaceRoot(root: string | null | undefined): string | null {
  const value = root?.trim()
  if (!value) return null
  return value.replace(/\\/g, "/").replace(/\/+$/g, "").toLowerCase()
}

function countCodevalancheAgentStudioProofClaims(proofCard: CodevalancheAgentStudioProofCard): CodevalancheAgentStudioRunHistoryItem["proofClaimCounts"] {
  return proofCard.claims.reduce(
    (counts, claim) => {
      counts[claim.status] += 1
      if (claim.waiver) counts.waived += 1
      return counts
    },
    { verified: 0, unverified: 0, unknown: 0, failed: 0, waived: 0 },
  )
}

// Enriched approval view for the trust surface: pairs the pending approval
// with the terminal command it would unblock so the user approves a concrete
// command, not an opaque scope. Derived purely from existing events.

function isCodevalancheAgentStudioProofCardVerified(proofCard: CodevalancheAgentStudioProofCard): boolean {
  return proofCard.status === "verified" || proofCard.status === "verified-with-waiver"
}
