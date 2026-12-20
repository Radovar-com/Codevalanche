/**
 * The presentation model of running work ("Runs waiting for you" and the
 * restart gate; the Running side panel is gone, owner 12 Oct 2026).
 *
 * Pure: no React, no clock of its own, no fetch. Every surface and the tests
 * read the same answer from here, which is the only way two surfaces cannot
 * disagree about how many runs need the user.
 *
 * THE CLOCK. The server sends `serverNowMs` with the snapshot and the run's own
 * ISO `startedAt`. The client records when the snapshot ARRIVED on its own
 * clock, and every tick after that reads
 *
 *     serverNow = clientNow + (serverNowMs - fetchedAtClientMs)
 *
 * so the timer keeps counting between polls without ever subtracting a client
 * clock from a server timestamp. On this machine the two clocks are close; on
 * a machine whose clock is minutes off, the naive subtraction would print a run
 * that started "in 4 minutes" or has been going for two hours. A timer is only
 * worth showing if it cannot lie.
 *
 * LIVENESS. The server decides it (see `codevalancheAgentRunningWork.ts`) and
 * this model obeys it without appeal. Every count a surface announces —
 * the header number, the attention badge, the background notice — counts LIVE
 * rows only. Stale rows are kept, in their own group, with the age of their
 * last event instead of a running timer: on the reference profile the four
 * "waiting" rows were 3 to 48 days old and one of them rendered a 1151-hour
 * stopwatch, which is not a live surface, it is an alarm nobody can switch off.
 */
import { formatCodevalancheSubagentDuration } from "./codevalancheSubagentPresentation.ts"
import type {
  CodevalancheRunningWorkAttention,
  CodevalancheRunningWorkItem,
} from "@/lib/agent/codevalancheAgentRunningWork.ts"
import { hasCodevalancheAgentRunStatusCapability } from "../../../lib/agent/codevalancheAgentRunStatusTable.ts"

export type CodevalancheRunningWorkClock = {
  /** The server clock at the moment the snapshot was built. */
  serverNowMs: number
  /** The CLIENT clock at the moment that snapshot arrived. */
  fetchedAtClientMs: number
}

type CodevalancheRunningWorkRowView = {
  item: CodevalancheRunningWorkItem
  /** "4m 9s", or null when the run carries no readable start timestamp. */
  elapsedLabel: string | null
  needsAttention: CodevalancheRunningWorkAttention | null
  /** True when the run belongs to the conversation currently on screen. */
  isCurrentConversation: boolean
  /** A run can only be stopped while it is actually executing. */
  canStop: boolean
  /** The server could not vouch for this run: no recent event, no worker. */
  isStale: boolean
  /**
   * "3d 4h" — how long ago this run last wrote anything. Set only for a stale
   * row, and rendered instead of the stopwatch: a run that has not moved in
   * three days has no elapsed time worth counting up.
   */
  lastSeenLabel: string | null
}

export type CodevalancheRunningWorkView = {
  /** Live runs parked on an approval, a question or a diff decision. */
  attention: CodevalancheRunningWorkRowView[]
  /** Live runs that are simply working. */
  working: CodevalancheRunningWorkRowView[]
  /**
   * Rows the server would not call live. Listed last, never counted, never
   * announced — but never dropped either: a run the app cannot reach is worse
   * than a run it cannot vouch for.
   */
  stale: CodevalancheRunningWorkRowView[]
  ordered: CodevalancheRunningWorkRowView[]
  /** LIVE rows only. This is the number in the panel header. */
  runningCount: number
  /** Every row on the list, live or not — what the empty state is decided on. */
  listedCount: number
  staleCount: number
  attentionCount: number
  /**
   * Live runs needing the user that are NOT the conversation on screen. This
   * is the number the badge shows: a card the reader is already looking at
   * does not need to be announced a second time.
   */
  backgroundAttentionCount: number
  /**
   * The identities behind `backgroundAttentionCount`. The notice dismisses by
   * this set, so dismissing it once does not silence the NEXT run that needs
   * the user, and a re-render cannot resurrect it either.
   */
  backgroundAttentionRunIds: string[]
  automationCount: number
  subagentCount: number
}

/**
 * The cadence one shared poller should run at, given what every mounted
 * subscriber asked for.
 *
 * The rule in one line: never slower than the most demanding reader, never
 * faster than the only reader needs, and nothing at all when nobody is
 * mounted. It lives here, next to the rest of the surface's arithmetic, so it
 * can be tested without a DOM.
 */
export function resolveCodevalancheRunningWorkPollMs(
  requested: readonly number[],
): number | null {
  const valid = requested.filter((ms) => Number.isFinite(ms) && ms > 0)
  if (valid.length === 0) return null
  return Math.min(...valid)
}

/** The server's clock, projected onto a client tick. */
export function resolveCodevalancheRunningWorkNowMs(
  clock: CodevalancheRunningWorkClock,
  clientNowMs: number,
): number {
  return clientNowMs + (clock.serverNowMs - clock.fetchedAtClientMs)
}

/**
 * The row offers Stop when the run takes a new Stop (`acceptsStop` in the one
 * status table, `lib/agent/codevalancheAgentRunStatusTable.ts`): executing,
 * held at an approval or a question, or not yet finished by the server after
 * its changes were written. One whose cancel has been accepted is on its way
 * out -- offering Stop again would be a button that does nothing. An
 * interrupted run takes a Stop too, but what happens to it is the person's
 * choice on the conversation's recovery row (Continue, Verify, Repeat, End
 * run), which this row's Open leads to; this row does not offer Stop.
 */
export function canStopCodevalancheRunningWorkItem(item: CodevalancheRunningWorkItem): boolean {
  if (item.cancelRequested) return false
  return hasCodevalancheAgentRunStatusCapability(item.status, "acceptsStop")
    && !hasCodevalancheAgentRunStatusCapability(item.status, "awaitsRecoveryChoice")
}

export function buildCodevalancheRunningWorkView(
  items: readonly CodevalancheRunningWorkItem[],
  input: {
    clock: CodevalancheRunningWorkClock
    clientNowMs: number
    currentWorkspaceId?: string | null
    currentConversationId?: string | null
  },
): CodevalancheRunningWorkView {
  const nowMs = resolveCodevalancheRunningWorkNowMs(input.clock, input.clientNowMs)
  const currentWorkspaceId = input.currentWorkspaceId?.trim() || null
  const currentConversationId = input.currentConversationId?.trim() || null

  const rows = items.map((item): CodevalancheRunningWorkRowView => {
    const isStale = item.liveness === "stale"
    return {
      item,
      // Elapsed is recomputed from startedAt on every tick rather than advanced
      // from the snapshot's own elapsedMs: a snapshot that is 8 s stale would
      // otherwise print a timer 8 s behind the one inside the conversation.
      // A stale row gets no stopwatch at all — see `lastSeenLabel`.
      elapsedLabel: isStale ? null : formatCodevalancheSubagentDuration(resolveElapsedMs(item, nowMs)),
      needsAttention: item.needsAttention,
      isCurrentConversation: Boolean(
        currentWorkspaceId && currentConversationId
          && item.workspaceId === currentWorkspaceId && item.conversationId === currentConversationId,
      ),
      canStop: canStopCodevalancheRunningWorkItem(item),
      isStale,
      lastSeenLabel: isStale ? formatCodevalancheSubagentDuration(resolveLastSeenMs(item, nowMs)) : null,
    }
  })

  const live = rows.filter((row) => !row.isStale)
  const stale = rows.filter((row) => row.isStale)
  const attention = live.filter((row) => row.needsAttention !== null)
  const working = live.filter((row) => row.needsAttention === null)
  const background = attention.filter((row) => !row.isCurrentConversation)

  return {
    attention,
    working,
    stale,
    ordered: [...attention, ...working, ...stale],
    runningCount: live.length,
    listedCount: rows.length,
    staleCount: stale.length,
    attentionCount: attention.length,
    backgroundAttentionCount: background.length,
    backgroundAttentionRunIds: background.map((row) => row.item.runId),
    automationCount: live.filter((row) => row.item.origin === "automation").length,
    subagentCount: live.reduce((total, row) => total + row.item.activeChildCount, 0),
  }
}

/**
 * Recompute from the ISO start, and fall back to the snapshot's own reading
 * only when the timestamp cannot be parsed. Null stays null: a run with no
 * readable start says nothing rather than claiming it began this instant.
 */
function resolveElapsedMs(item: CodevalancheRunningWorkItem, nowMs: number): number | null {
  const startedAtMs = item.startedAt ? Date.parse(item.startedAt) : Number.NaN
  if (Number.isFinite(startedAtMs)) return Math.max(0, nowMs - startedAtMs)
  return item.elapsedMs
}

/** Same rule, for the last event this run wrote. */
function resolveLastSeenMs(item: CodevalancheRunningWorkItem, nowMs: number): number | null {
  const lastMs = item.lastTs ? Date.parse(item.lastTs) : Number.NaN
  if (Number.isFinite(lastMs)) return Math.max(0, nowMs - lastMs)
  return item.lastEventAgeMs
}
