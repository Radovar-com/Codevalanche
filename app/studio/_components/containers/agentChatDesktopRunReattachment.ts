import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import type { AgentChatDesktopProtocolEntryIds } from "./agentChatDesktopProtocolLifecycle.ts"
import { hasCodevalancheAgentRunStatusCapability } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import type { CodevalancheAgentRunStreamHeartbeat } from "../../../../lib/agent/codevalancheAgentRunStreamHeartbeat.ts"
import type { StudioAction } from "../../_state/studioReducer.ts"

/**
 * Reattaching a conversation to a run whose live stream ended before the run
 * did, without becoming a second writer.
 *
 * Two separate questions, both answered here so both can be tested without a
 * React tree:
 *
 *   1. SHOULD this run be followed? Measured on 0.2.6487 (5c0ef1a4d) the
 *      conversation followed a run in exactly ONE case -- the `no-chat-entry`
 *      branch of the success chain (`agentChatDesktopProtocolRunLifecycle.ts`).
 *      Every other early stream end left the run alone: an approval raised
 *      after the stream died was never seen (D42), and the answer written
 *      after the user approved it from the restore-once path in
 *      `handleApproveDesktopAgentApproval` was never shown either. The stream
 *      ending is not a verdict about the RUN; only the run's own status is.
 *
 *   2. What may the reattachment WRITE? The conversation already holds local
 *      entries for this turn, and the server holds its own persisted copy of
 *      the same turn. If both are rendered the user sees the prompt twice, or
 *      a truncated streamed answer beside the complete server one. The rule is
 *      adopt, never append: when the server's projection carries the answer,
 *      the local streamed entry is DROPPED and the server copy is refreshed
 *      into view; when it does not (an empty assistant body aborts server-side
 *      persistence entirely -- D13), the local entry is kept, because dropping
 *      it would leave the turn with no answer at all.
 */

/**
 * Both questions below are columns of the one status table
 * (`lib/agent/codevalancheAgentRunStatusTable.ts`):
 *
 *  - SETTLED is `endedForConversation`: the three end statuses, a native
 *    harness's turn that changed files (`external_diff_*`, which never projects
 *    `finished`, and whose `_ready` is not finished on the server for a moment
 *    -- Lot fidelity F-C), and `interrupted`, which waits for the person's
 *    choice on its row, not for the server (Lot G — G1, TR-12). Following any
 *    of them would be a second writer for no gain.
 *  - ADOPTED is `hasResultToAdopt`: the same, without `interrupted`.
 *
 * A run waiting on a human (`awaitsPersonGate`) is followed more slowly: no new
 * event can arrive until the user acts.
 */

export type AgentChatDesktopRunReattachmentPlan =
  | Readonly<{ kind: "settled"; reason: "no_run_id" | "status_settled" }>
  | Readonly<{ kind: "follow"; runId: string; cursorSeq: number; waitingOnUser: boolean }>

/**
 * Decide whether the conversation must keep following this run after its live
 * stream ended. Deliberately independent of WHICH decision the success chain
 * reached: the stream carrying an answer does not prove the run is over, and
 * that assumption is what left approvals and post-approval answers invisible.
 */
export function planAgentChatDesktopRunReattachment(input: {
  runId: string | null | undefined
  status: string | null | undefined
  cursorSeq?: number
}): AgentChatDesktopRunReattachmentPlan {
  const runId = (input.runId ?? "").trim()
  if (!runId) return { kind: "settled", reason: "no_run_id" }
  const status = (input.status ?? "").trim()
  if (!status || hasCodevalancheAgentRunStatusCapability(status, "endedForConversation")) {
    return { kind: "settled", reason: "status_settled" }
  }
  const cursorSeq = typeof input.cursorSeq === "number" && Number.isFinite(input.cursorSeq)
    ? Math.max(0, Math.floor(input.cursorSeq))
    : 0
  return {
    kind: "follow",
    runId,
    cursorSeq,
    waitingOnUser: hasCodevalancheAgentRunStatusCapability(status, "awaitsPersonGate"),
  }
}

export type AgentChatDesktopRunAdoptionPlan = Readonly<{
  /**
   * Local entry ids the conversation must drop before refreshing, because the
   * server's persisted copy of the same turn is about to replace them.
   *
   * Lot fidelity F-C: these are the turn's DRAFT-keyed copies. The lifecycle
   * puts the turn back at once, as it was read and bound to the run
   * (`keepAgentChatDesktopSettledTurn`), so the server's copy replaces it by
   * run identity only when it is on screen -- never a prompt left without its
   * answer by a read that came before the server wrote the turn.
   */
  dropLocalEntryIds: readonly string[]
  /** Refetch the persisted conversation so the server's copy is rendered. */
  shouldRefresh: boolean
  /** Why, in one token, for the receipt and for tests. */
  reason: "server_owns_turn" | "local_owns_turn" | "not_terminal"
}>

/**
 * The two-writers rule at the moment a followed run reaches a terminal state.
 *
 * `serverAnswerBody` is what the restored projection says the turn's answer is.
 * When it has substance, the server is the single writer for this turn and the
 * local streamed entries go; when it is empty the local entries stay, because
 * server-side persistence refuses an empty assistant body and would leave the
 * prompt hanging with nothing under it.
 */
export function planAgentChatDesktopRunAdoption(input: {
  status: string | null | undefined
  entryIds: AgentChatDesktopProtocolEntryIds
  /**
   * Local cards this turn added beside the prompt/answer pair -- today the
   * "Codevalanche needs your input" question card, whose id is
   * `${assistantEntryId}:question:${requestId}`.
   *
   * It has to be in the drop set. `waiting_user_input` is followed now, where
   * on 5c0ef1a4d it was never followed at all, so this is the first build in
   * which a question card can still be on screen when the server's copy of the
   * turn is refreshed into view beside it. Dropping the pair and leaving the
   * card behind would show the user a question, already answered, hanging
   * under the finished turn.
   */
  extraLocalEntryIds?: readonly string[]
  serverAnswerBody: string | null | undefined
}): AgentChatDesktopRunAdoptionPlan {
  const status = (input.status ?? "").trim()
  if (!hasCodevalancheAgentRunStatusCapability(status, "hasResultToAdopt")) {
    return { dropLocalEntryIds: [], shouldRefresh: false, reason: "not_terminal" }
  }
  const serverAnswer = (input.serverAnswerBody ?? "").trim()
  if (!serverAnswer) {
    return { dropLocalEntryIds: [], shouldRefresh: true, reason: "local_owns_turn" }
  }
  const extras = (input.extraLocalEntryIds ?? [])
    .map((id) => (typeof id === "string" ? id.trim() : ""))
    .filter((id) => id.length > 0)
  return {
    dropLocalEntryIds: [
      ...new Set([input.entryIds.userEntryId, input.entryIds.assistantEntryId, ...extras]),
    ],
    shouldRefresh: true,
    reason: "server_owns_turn",
  }
}

/** What the server believes this turn's answer is, across projection shapes. */
export function readAgentChatDesktopRunServerAnswerBody(
  projection: Pick<CodevalancheAgentStudioProjection, "assistantMessage"> | null | undefined,
): string {
  return (projection?.assistantMessage ?? "").trim()
}

/**
 * Server-derived run age.
 *
 * The live row used to count from `Date.now()` at submit time, which any
 * reattachment resets to zero -- the "Starting workspace run 0s" that stayed at
 * 0s for thirteen minutes (D12). A heartbeat and a restored projection both
 * carry the run's own start, so prefer that and fall back to the local clock
 * only when the server has not told us yet.
 */
export function resolveAgentChatDesktopRunStartedAtMs(input: {
  serverStartedAt?: string | null
  serverElapsedMs?: number | null
  nowMs: number
  fallbackStartedAtMs: number | null
}): number | null {
  const serverStartedAt = (input.serverStartedAt ?? "").trim()
  if (serverStartedAt) {
    const parsed = Date.parse(serverStartedAt)
    // A start in the future is a clock skew, not a run that has not begun; the
    // row would render a negative age, so fall through to the local clock.
    if (Number.isFinite(parsed) && parsed <= input.nowMs) return parsed
  }
  const elapsedMs = input.serverElapsedMs
  if (typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0) {
    return input.nowMs - elapsedMs
  }
  return input.fallbackStartedAtMs
}

/**
 * Re-anchor the live row to the run's own start, as the server reports it on a
 * heartbeat. The row's clock is set to `Date.now()` at submit time; the server
 * knows when the run actually started, and that is the number that survives a
 * reattachment.
 */
export function applyAgentChatDesktopServerRunHeartbeatClock(
  input: { dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void },
  runContext: { conversationKey: string },
  heartbeat: CodevalancheAgentRunStreamHeartbeat,
  nowMs: number = Date.now(),
): void {
  const startedAtMs = resolveAgentChatDesktopRunStartedAtMs({
    serverStartedAt: heartbeat.startedAt,
    serverElapsedMs: heartbeat.elapsedMs,
    nowMs,
    fallbackStartedAtMs: null,
  })
  if (startedAtMs === null) return
  input.dispatchChatActionForConversation(runContext.conversationKey, {
    type: "chat/setRunningStartedAt",
    startedAtMs,
  })
}
