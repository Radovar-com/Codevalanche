import { withAbortSignal } from "../../../../lib/ai/abort.ts"
import type { CodevalancheAgentRunStatus } from "../../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { hasCodevalancheAgentRunStatusCapability } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"

/**
 * Follow a run whose live stream ended before the run did.
 *
 * The run POST's response body is the only live channel a conversation has.
 * When it closes early -- measured on 0.2.6485, 2026-09-04, run_340: a local
 * Gemma 4 turn went silent for minutes while the model thought, the stream
 * ended, and the client showed "Running desktop agent" on a local clock while
 * the server had an approval waiting; then, after the approval, nothing at all
 * while the answer was being written -- the run survives on the server by
 * design (navigation and reload reattach to it) but the conversation that
 * started it learns nothing until the user leaves and comes back.
 *
 * This asks the server on a fixed cadence until the run reaches a terminal
 * status, handing every projection to the caller (approvals and questions
 * appear when they are raised) and stopping the moment the authority that
 * started the run is no longer current. Bounded: a run nobody can finish must
 * not keep a tab polling forever.
 *
 * Lot E — E2 (the Studio's 5 s poll law): every 5 s, the watched-run poll's own
 * cadence (it was 3 s), and 720 attempts, so the bound stays about an hour.
 */
export const AGENT_CHAT_DESKTOP_RUN_FOLLOW_INTERVAL_MS = 5_000
/**
 * While the run is blocked on a human -- an approval card, a question -- no new
 * event can arrive until the user acts, so asking every 5 s is 720 pointless
 * projection rebuilds an hour. Back off to 10 s for those statuses only; the
 * card is already on screen. An owned native text Send keeps the normal
 * cadence because the engine can restart before the person answers.
 */
export const AGENT_CHAT_DESKTOP_RUN_FOLLOW_WAITING_INTERVAL_MS = 10_000
export const AGENT_CHAT_DESKTOP_RUN_FOLLOW_MAX_ATTEMPTS = 720

/**
 * Where a follow ends: the run is over AS FAR AS THE CONVERSATION IS CONCERNED
 * (`endedForConversation` in `lib/agent/codevalancheAgentRunStatusTable.ts`),
 * which is more than the three statuses the server ends a run in:
 *
 *  - Lot G — G1 (TR-12 🟡): a run that waits for the person's CHOICE
 *    (`interrupted`) is alive on the server, but nothing the server does moves
 *    it: only the person's Continue, Verify, Repeat or Stop on its row does, and
 *    that row is drawn from the projection the follow has just published.
 *    Following it kept the composer "working" for up to 720 x 5 s.
 *  - Lot fidelity F-C (9 Oct 2026): a native harness's turn that changed files
 *    never projects as `finished`. Its tool resolved with the diff of what it
 *    had already written, the server records that diff as applied and finishes
 *    the run (`_runtimeQuota.ts`), and the projection reads
 *    `external_diff_decided` (or `external_diff_ready` in the moment between).
 *    The follow kept asking for a `finished` that never came, and then said it
 *    could not confirm the outcome.
 *
 * The reattachment planner asks the same column (`agentChatDesktopRunReattachment.ts`).
 */
function hasAgentChatDesktopRunFollowEnded(status: string): boolean {
  return !isAgentChatDesktopRunLiveStatus(status)
    || hasCodevalancheAgentRunStatusCapability(status.trim(), "endedForConversation")
}

/**
 * The server may still move this run: any status whose row is not `terminal`
 * (the three end statuses, and `external_diff_decided`, a finished run that
 * changed files). A status this build has no row for counts as live: following
 * a run a moment too long costs a read, and dropping one loses its answer.
 */
export function isAgentChatDesktopRunLiveStatus(status: string | null | undefined): boolean {
  const value = (status ?? "").trim()
  return value.length > 0 && !hasCodevalancheAgentRunStatusCapability(value, "terminal")
}

export async function followAgentChatDesktopRunToTerminal(input: {
  runId: string
  restore: (runId: string) => Promise<{
    ok: boolean
    projection?: CodevalancheAgentStudioProjection | null
    restoreState?: string
    nativeRunStatus?: CodevalancheAgentRunStatus
    quotaCheckpoint?: unknown
  }>
  isCurrent: () => boolean
  signal?: AbortSignal
  nativeTextSend?: boolean
  onProjection?: (projection: CodevalancheAgentStudioProjection) => void
  onTerminal: (projection: CodevalancheAgentStudioProjection) => void
  sleep?: (ms: number) => Promise<void>
  intervalMs?: number
  waitingIntervalMs?: number
  maxAttempts?: number
}): Promise<"terminal" | "stale" | "exhausted" | "gone" | "paused"> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
    if (input.signal?.aborted) { resolve(); return }
    const finish = () => {
      clearTimeout(timer)
      input.signal?.removeEventListener("abort", finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    input.signal?.addEventListener("abort", finish, { once: true })
  }))
  const intervalMs = input.intervalMs ?? AGENT_CHAT_DESKTOP_RUN_FOLLOW_INTERVAL_MS
  const waitingIntervalMs = input.waitingIntervalMs ?? AGENT_CHAT_DESKTOP_RUN_FOLLOW_WAITING_INTERVAL_MS
  const maxAttempts = input.maxAttempts ?? AGENT_CHAT_DESKTOP_RUN_FOLLOW_MAX_ATTEMPTS
  let nextIntervalMs = intervalMs
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (input.signal?.aborted || !input.isCurrent()) return "stale"
    await sleep(nextIntervalMs)
    if (input.signal?.aborted || !input.isCurrent()) return "stale"
    let restored: Awaited<ReturnType<typeof input.restore>>
    try {
      // A confirmed Stop must release the run even if its read is still pending.
      restored = await withAbortSignal(input.restore(input.runId), input.signal)
    } catch {
      if (input.signal?.aborted || !input.isCurrent()) return "stale"
      // A transport hiccup is not a verdict; the next tick asks again.
      continue
    }
    if (input.signal?.aborted || !input.isCurrent()) return "stale"
    // Ș6 (28 Nov 2026): after an engine restart the log may say the run does not exist (or is not this
    // account's). That answer is about the RUN, not the read: asking again for an hour kept the
    // conversation "working" with nothing that could ever arrive.
    if (restored.restoreState === "gone" || restored.restoreState === "unauthorized") return "gone"
    // Paused on its quota: nothing moves until the reset, and the caller says so.
    if (restored.quotaCheckpoint) return "paused"
    const projection = restored.ok ? restored.projection ?? null : null
    if (!projection || projection.runId !== input.runId) continue
    if (!input.isCurrent()) return "stale"
    input.onProjection?.(projection)
    // The diff can be visible before the native engine records the run's end.
    if (projection.nativeTerminalOutcome || hasAgentChatDesktopRunFollowEnded(restored.nativeRunStatus ?? projection.status)) {
      input.onTerminal(projection)
      return "terminal"
    }
    const keepNativeCadence = input.nativeTextSend && restored.nativeRunStatus !== undefined
    nextIntervalMs = !keepNativeCadence && hasCodevalancheAgentRunStatusCapability(projection.status, "awaitsPersonGate")
      ? waitingIntervalMs
      : intervalMs
  }
  return "exhausted"
}
