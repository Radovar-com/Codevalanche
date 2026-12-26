import {
  compareCodevalancheAgentStudioRunHistoryItems,
  type CodevalancheAgentStudioProjection,
  type CodevalancheAgentStudioRunHistoryItem,
} from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import {
  isCodevalancheDesktopAgentProjectionAwaitingPerson,
  shouldPollCodevalancheDesktopAgentProjection,
} from "./codevalancheDesktopAgentRunStorage.ts"
import { hasCodevalancheAgentRunStatusCapability, readCodevalancheAgentStudioLifecycleStatus } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"

/**
 * H102, THE STUDIO HALF: a run lost in a hard crash is found from the run
 * history, not from a breadcrumb the crash may have eaten.
 *
 * Measured on the installed 0.2.7793 (A7 hard window, 23 Sep 2026): a native
 * run lost with the app came back `interrupted` -- it waits for the person's
 * Continue / Verify / Repeat / Stop -- and its conversation showed the prompt
 * and nothing else, at 10 s, 30 s and 90 s after the restart. The owner's
 * sidecar.log has no `d/agent/runs/<id>/events` request for that run after
 * either restart: the Studio never asked for it.
 *
 * WHY IT NEVER ASKED. The only thing that led an opened conversation to its
 * run's state was the run id the Studio itself wrote to localStorage when the
 * run started (`writeStoredDesktopAgentRunId`). A hard kill 13 s later is
 * allowed to lose that write, and a run started from the phone, the queue or
 * another window never had it here at all. The open effect then read no id,
 * set no projection, and the recovery row -- which draws only from a
 * projection -- had nothing to draw.
 *
 * WHAT READS IT NOW. The run history the same open already fetches
 * (`GET d/agent/runs`, one per open, unchanged) carries every run of the
 * project with its conversation and status; the history route reconciles a
 * dead run into `interrupted` before it answers. When the conversation's
 * newest run is `interrupted` and nothing on screen is showing it, the
 * conversation asks for that run's state ONCE (`restoreCodevalancheAgentStudioRun`,
 * the read the stored-id path already uses) and draws the existing recovery
 * row from it. No timer, no new route, no new authority: the history says
 * which run, the run's own events say what it is. A live run discovered this
 * way can already be held at a local approval that history labels as running.
 */
export function selectAgentChatOpenRunToHydrate(input: {
  readonly conversationId: string
  readonly projection: CodevalancheAgentStudioProjection | null
  readonly runHistory: readonly CodevalancheAgentStudioRunHistoryItem[]
  readonly observeLive?: boolean
  /** True when this conversation already asked for this run and needs no second ask. */
  readonly isAlreadyAttempted: (runId: string) => boolean
}): string | null {
  const conversationId = input.conversationId.trim()
  if (!conversationId) return null
  let latest: CodevalancheAgentStudioRunHistoryItem | null = null
  for (const run of input.runHistory) {
    if ((run.conversationId ?? "").trim() !== conversationId || !run.runId.trim()) continue
    if (!latest || compareCodevalancheAgentStudioRunHistoryItems(run, latest) < 0) latest = run
  }
  // Only the conversation's NEWEST run. An older interrupted run behind a turn
  // that already answered is not the decision this conversation is waiting on.
  if (!latest || !(hasCodevalancheAgentRunStatusCapability(readCodevalancheAgentStudioLifecycleStatus(latest), "awaitsRecoveryChoice")
    || ((input.observeLive || isAutomationRunId(latest.runId)) && doesAgentChatHistoryRunHoldTurn(latest)))) return null
  const runId = latest.runId.trim()
  const projection = input.projection
  if (projection?.runId) {
    if (projection.runId === runId) return null
    // A run that is live or waiting on the person owns the screen; nothing here
    // may replace it.
    if (shouldPollCodevalancheDesktopAgentProjection(projection)) return null
    if (isCodevalancheDesktopAgentProjectionAwaitingPerson(projection)) return null
    // Replace only a projection the history PROVES is older. One the history
    // does not list yet is newer than this history read, never older.
    const shown = input.runHistory.find((run) => run.runId === projection.runId)
    if (!shown || compareCodevalancheAgentStudioRunHistoryItems(shown, latest) <= 0) return null
  }
  if (input.isAlreadyAttempted(runId)) return null
  return runId
}

/**
 * An automation's run starts in the engine, never in a window, so no window has
 * a stored id or a submit of its own for it. Without this its conversation,
 * opened while it works, stayed on "Starting" and never showed its approval.
 * The prefix is the engine's (`agents_automations.rs`).
 */
function isAutomationRunId(runId: string): boolean {
  return runId.trim().startsWith("run_automation_")
}

export function doesAgentChatHistoryRunHoldTurn(run: CodevalancheAgentStudioRunHistoryItem | undefined): boolean {
  return hasCodevalancheAgentRunStatusCapability(readCodevalancheAgentStudioLifecycleStatus(run),
    run?.nativeRunStatus ? "occupiesTurn" : "mayStillAct")
}

/**
 * The run's end is recorded, so its turn is written and can be read once:
 * `terminal` in the one status table (`lib/agent/codevalancheAgentRunStatusTable.ts`).
 * That includes `external_diff_decided`: a native turn that changed files ends
 * there and never projects `finished` (Lot fidelity F-C), and the list this
 * replaced -- `finished`, `failed`, `cancelled` -- left such a queued run's
 * answer missing. Asked by the selector below and by the read it leads to
 * (`useAgentChatRunObservation.ts`), so the two cannot disagree.
 */
export function isAgentChatRunHydrationTerminalStatus(status: string | null | undefined): boolean {
  return hasCodevalancheAgentRunStatusCapability(status, "terminal")
}

/**
 * A queued native run can finish after the RSC read but before this window
 * observes its claim. Its reserved R14 prompt identifies the missing answer.
 * Terminal history permits one read without starting or resuming a turn. A
 * late claim can instead supply its terminal projection while the open's
 * history still says running; that same-run terminal evidence permits the
 * same bounded read.
 */
export function selectAgentChatUnobservedTerminalRunToHydrate(input: {
  readonly workspaceId: string
  readonly conversationId: string
  readonly projection: CodevalancheAgentStudioProjection | null
  readonly runHistory: readonly CodevalancheAgentStudioRunHistoryItem[]
  readonly entries: ReadonlyArray<{ readonly id: string; readonly kind: string; readonly relatedId?: string | null }> | null | undefined
  readonly lifecycleOwnsRun: boolean
  /** Exact run consumed through its terminal event by this open's observer. */
  readonly observedRunId?: string | null
  readonly isAlreadyAttempted: (runId: string) => boolean
}): string | null {
  if (input.lifecycleOwnsRun) return null
  const workspaceId = input.workspaceId.trim(), conversationId = input.conversationId.trim()
  if (!workspaceId || !conversationId) return null
  let latest: CodevalancheAgentStudioRunHistoryItem | null = null
  for (const run of input.runHistory) {
    if (run.workspaceId !== workspaceId || run.conversationId !== conversationId || !run.runId.trim()) continue
    if (!latest || compareCodevalancheAgentStudioRunHistoryItems(run, latest) < 0) latest = run
  }
  if (!latest) return null
  const runId = latest.runId.trim()
  const projection = input.projection
  const historyStatus = readCodevalancheAgentStudioLifecycleStatus(latest)
  const terminalHistory = isAgentChatRunHydrationTerminalStatus(historyStatus)
  // N88: the project engine starts a cut agent again by itself, so this window
  // can still hold the interrupted run after the new one ended. Its choices are
  // no longer the conversation's: Repeat would send the whole task again. The
  // ended run takes its place, whether or not its answer is already drawn.
  if (terminalHistory && projection?.runId && projection.runId !== runId
    && hasCodevalancheAgentRunStatusCapability(projection.status, "awaitsRecoveryChoice")) {
    const shown = input.runHistory.find(run => run.runId === projection.runId)
    return shown && compareCodevalancheAgentStudioRunHistoryItems(shown, latest) > 0 && !input.isAlreadyAttempted(runId) ? runId : null
  }
  if (input.observedRunId === runId) return null
  // The open's history still says the run is working (not held at a gate).
  const workingHistory = hasCodevalancheAgentRunStatusCapability(historyStatus, "mayStillAct")
    && !hasCodevalancheAgentRunStatusCapability(historyStatus, "awaitsPersonGate")
  const terminalFirstRead = workingHistory
    && projection?.runId === runId && isAgentChatRunHydrationTerminalStatus(readCodevalancheAgentStudioLifecycleStatus(projection))
  if (!terminalHistory && !terminalFirstRead) return null
  const representedNativePrompt = (input.entries ?? []).some(entry => entry.kind === "user"
    && entry.relatedId === runId && entry.id === `message:desktop-run-user:${runId}`)
  if (!representedNativePrompt || !isAgentChatRunAnswerMissingFromTranscript({ runId, entries: input.entries })) return null
  if (projection?.runId) {
    if (shouldPollCodevalancheDesktopAgentProjection(projection)
      || isCodevalancheDesktopAgentProjectionAwaitingPerson(projection)
      || hasCodevalancheAgentRunStatusCapability(projection.status, "awaitsRecoveryChoice")) return null
    if (projection.runId !== runId) {
      const shown = input.runHistory.find(run => run.runId === projection.runId)
      if (!shown || compareCodevalancheAgentStudioRunHistoryItems(shown, latest) <= 0) return null
    }
  }
  return input.isAlreadyAttempted(runId) ? null : runId
}

/**
 * Whether the conversation on screen still lacks the persisted answer row of
 * this run.
 *
 * The Studio page's conversation is rendered by the server when the app opens,
 * and the startup reconciliation that writes a lost run's turn ("The run was
 * interrupted before it produced an answer.") runs after the first paint, on
 * the `studio.interactive` latch. On 0.2.7793 (sidecar log, 23 Sep 02:33): the
 * page was served before the first API request at +1.0 s, the reconciliation
 * started at +2.7 s and had appended the rows by +6.6 s, and nothing on the page
 * asked for the conversation again -- which is why even the persisted answer
 * row stayed invisible. The row is the server's `agent` entry whose
 * `relatedId` is the run.
 */
export function isAgentChatRunAnswerMissingFromTranscript(input: {
  readonly runId: string
  readonly entries: ReadonlyArray<{ readonly kind: string; readonly relatedId?: string | null }> | null | undefined
}): boolean {
  const runId = input.runId.trim()
  if (!runId) return false
  return !(input.entries ?? []).some((entry) => entry.kind === "agent" && entry.relatedId === runId)
}

/**
 * The key this run's ONE transcript refresh is merged on, while it waits for a
 * decision (see `agentChatSettledRunRefresh.ts`). Deliberately not the bare run
 * id: that key belongs to the refresh the run's END asks for -- a Stop writes
 * the turn again -- and spending it here would swallow that one.
 */
export function buildAgentChatInterruptedRunRefreshKey(runId: string): string {
  return `interrupted:${runId.trim()}`
}

/**
 * Which open of which conversation has finished its own stored-run-id restore.
 * The history hydration waits for it, so the two can never both write the
 * projection of the same open (the stored run may be an older one).
 */
export function buildAgentChatDesktopRunOpenRestoreKey(conversationKey: string, modelAuthorityEpoch: string): string {
  return `${conversationKey}\u001f${modelAuthorityEpoch}`
}

/**
 * L7 (plan nota 10): the context meter of a conversation whose turns this window did not start.
 *
 * The meter draws only from a run this window has read, and the window reads a run it started (the stored id), a
 * live one it watches, or an interrupted one. The Coordinator's own turns (its wakes) and every agent's turns are
 * started by the project engine, so once they finished with their answer on screen nothing read them here, and the
 * Coordinator's and the agents' windows showed "No measurement". The conversation's NEWEST finished run is read once,
 * for its context reading only, when nothing on screen has one. A live run is its watcher's; a run already shown,
 * or already asked for, is not asked for again.
 */
export function selectAgentChatContextReadingRunToHydrate(input: {
  readonly conversationId: string
  readonly projection: Pick<CodevalancheAgentStudioProjection, "runId" | "status"> | null
  readonly hasContextReading: boolean
  readonly runHistory: readonly CodevalancheAgentStudioRunHistoryItem[]
  readonly isAlreadyAttempted: (runId: string) => boolean
}): string | null {
  if (input.hasContextReading) return null
  const conversationId = input.conversationId.trim()
  if (!conversationId) return null
  let latest: CodevalancheAgentStudioRunHistoryItem | null = null
  for (const run of input.runHistory) {
    if ((run.conversationId ?? "").trim() !== conversationId || !run.runId.trim()) continue
    if (!latest || compareCodevalancheAgentStudioRunHistoryItems(run, latest) < 0) latest = run
  }
  if (!latest || !isAgentChatRunHydrationTerminalStatus(readCodevalancheAgentStudioLifecycleStatus(latest))) return null
  const runId = latest.runId.trim()
  if (input.projection?.runId === runId || input.isAlreadyAttempted(runId)) return null
  return runId
}
