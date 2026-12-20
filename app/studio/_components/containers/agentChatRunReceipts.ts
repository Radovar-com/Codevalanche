import type { StudioAction } from "../../_state/studioReducer.ts"
import type { StudioAgentRunContext } from "./useStudioRunController.ts"

export {
  AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE,
  createAgentChatAdmissionCancelLatch,
  stopAgentChatDesktopRun,
} from "./agentChatStopRunActions.ts"

export function runAgentChatModelAuthorityProviderCallback(input: {
  isAuthorityCurrent: () => boolean
  onStale?: () => void
  publish: () => void
}): boolean {
  if (!input.isAuthorityCurrent()) {
    input.onStale?.()
    return false
  }
  input.publish()
  return true
}

const AGENT_CHAT_QUEUE_CLAIM_RENEW_INTERVAL_MS = 20_000

export function createAgentChatQueueClaimLease(input: {
  releaseClaim: () => boolean | Promise<boolean>
  renewClaim: (renewalRequestId: string) => boolean | Promise<boolean>
  renewalIntervalMs?: number
  renewalSessionId?: string
  setTimeoutImpl?: (callback: () => void | Promise<void>, delayMs: number) => unknown
  clearTimeoutImpl?: (timer: unknown) => void
}) {
  let state: "unbound" | "server-bound" | "releasing" | "released" | "disposed" = "unbound"
  let renewalTimer: unknown = null
  let activeRenewal: Promise<void> | null = null
  let renewalSequence = 0
  const requestedIntervalMs = input.renewalIntervalMs ?? AGENT_CHAT_QUEUE_CLAIM_RENEW_INTERVAL_MS
  const renewalIntervalMs = Number.isFinite(requestedIntervalMs) && requestedIntervalMs > 0
    ? Math.floor(requestedIntervalMs)
    : AGENT_CHAT_QUEUE_CLAIM_RENEW_INTERVAL_MS
  const renewalSessionId = input.renewalSessionId?.trim() ||
    `pqcr_${globalThis.crypto.randomUUID()}`
  const setTimeoutImpl = input.setTimeoutImpl ?? ((callback, delayMs) =>
    globalThis.setTimeout(callback, delayMs))
  const clearTimeoutImpl = input.clearTimeoutImpl ?? ((timer) =>
    globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>))

  function clearRenewalTimer() {
    if (renewalTimer === null) return
    clearTimeoutImpl(renewalTimer)
    renewalTimer = null
  }

  async function waitForActiveRenewal() {
    const renewal = activeRenewal
    if (renewal) await renewal.catch(() => undefined)
  }

  function scheduleRenewal() {
    if (state !== "unbound" || renewalTimer !== null) return
    renewalTimer = setTimeoutImpl(() => {
      renewalTimer = null
      if (state !== "unbound") return
      renewalSequence += 1
      const renewal = Promise.resolve()
        .then(() => input.renewClaim(`${renewalSessionId}:${renewalSequence}`))
        .then(() => undefined, () => undefined)
      activeRenewal = renewal
      return renewal.finally(() => {
        if (activeRenewal === renewal) activeRenewal = null
        scheduleRenewal()
      })
    }, renewalIntervalMs)
  }

  scheduleRenewal()
  return {
    async bindServerRun(runId: string) {
      if (state !== "unbound" || !runId.trim()) return false
      state = "server-bound"
      clearRenewalTimer()
      await waitForActiveRenewal()
      return true
    },
    async releaseIfUnbound() {
      if (state !== "unbound") return false
      state = "releasing"
      clearRenewalTimer()
      await waitForActiveRenewal()
      try {
        return await input.releaseClaim()
      } finally {
        state = "released"
      }
    },
    dispose() {
      state = "disposed"
      clearRenewalTimer()
    },
  }
}

type DispatchChatActionForConversation = (conversationKey: string, action: StudioAction) => void

export type AgentChatRunReceiptContext = StudioAgentRunContext

/** The native admission or busy-queue receipt belongs to the attempt that is settling. */
export type AgentChatSendAdmissionReceipt = { admittedRunId?: string; startHandedToQueue?: boolean }
export type AgentChatRunSettlementOptions = AgentChatSendAdmissionReceipt & { directTurn?: boolean; turnId?: string; observedRunId?: string }

export function reportAgentChatRunOutcome(input: {
  runContext: AgentChatRunReceiptContext
  completed: boolean
  dispatchChatActionForConversation: DispatchChatActionForConversation
  onConversationRunStateChange?: (conversationId: string, state: "running" | "completed" | "idle") => void
}) {
  input.dispatchChatActionForConversation(input.runContext.conversationKey, {
    type: "chat/setRunning",
    isRunning: false,
  })
  input.onConversationRunStateChange?.(input.runContext.conversationId, input.completed ? "completed" : "idle")
}

/**
 * What a drain attempt did with the queue head.
 *  - `"admitted"` / `true`: the head was claimed and its run scheduled.
 *  - `"transient"` / `false`: a retryable refusal (a lost claim CAS race, a
 *    transport blip, an authority that changed under it). Bounded retry.
 *  - `"terminal"`: a non-retryable refusal the user must act on (no exact
 *    account/model/harness binding, a stale fast-mode binding, a blocked
 *    route). The head must NOT be re-claimed every lease -- it settles as
 *    Failed once and stays listed for steering, never a tight visible flip.
 */
type AgentChatQueueDrainOutcome = boolean | "admitted" | "transient" | "terminal"

function normalizeAgentChatQueueDrainOutcome(
  outcome: AgentChatQueueDrainOutcome,
): "admitted" | "transient" | "terminal" {
  if (outcome === true || outcome === "admitted") return "admitted"
  if (outcome === "terminal") return "terminal"
  return "transient"
}

export function createAgentChatQueueHydrationDrainCoordinator(options: {
  retryDelayMs?: number
  maxAttempts?: number
  /**
   * Called with the current set of head keys whose budget is spent, every
   * time that set changes (a head exhausts, a different head resets it, a
   * Retry forgets it). The composer's list reads it to show the row as
   * `failed` with a Retry, instead of a row that looks queued and never moves.
   */
  onExhaustedHeadsChanged?: (headRowKeys: ReadonlySet<string>) => void
  onExhaustedScope?: (scope: { workspaceId: string; conversationId: string }) => Promise<unknown>
} = {}) {
  // Lot E — E2 (the Studio's 5 s poll law): a retry re-asks the server, so by
  // default it waits five seconds (it was 250 ms). Tests pass their own delay.
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 5_000)
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 3))
  const handled = new Set<string>()
  const inFlight = new Set<string>()
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let currentSnapshotKey: string | null = null
  // The attempt budget CANNOT live on the snapshot key: claiming the head and
  // releasing it again each bump the authority's sequence, so every failed
  // drain hands the next poll a snapshot key this coordinator has never seen
  // and the `handled` set can never refuse it (QC-0118). A head that refuses
  // to start therefore looped forever at the polling interval -- claimed, so
  // gone from the pending projection, then released back into it -- which is
  // the queued follow-up that appears, disappears and reappears on its own.
  // The budget is keyed on the head draft id, which survives claim/release.
  const attemptsByHead = new Map<string, number>()
  const exhaustedHeads = new Set<string>()
  // Heads whose refusal is non-retryable (no binding, stale fast-mode, blocked
  // route). Unlike a spent transient budget, a terminal mark MUST survive the
  // head key flipping to `none` and back while that same row is claimed and
  // released -- otherwise clearing it on the flip resurrects the head and it is
  // re-claimed every lease (the queued follow-up bounce loop, owner 2026-09-11).
  const terminalHeads = new Set<string>()
  let currentHeadRowKey: string | null = null
  let disposed = false

  function publishExhaustedHeads() {
    options.onExhaustedHeadsChanged?.(new Set(exhaustedHeads))
  }
  function clearHeadBudgets() {
    attemptsByHead.clear()
    // A terminal head keeps its Failed mark until Retry forgets it; only spent
    // transient budgets clear when the work changes.
    let changed = false
    for (const headRowKey of [...exhaustedHeads]) {
      if (terminalHeads.has(headRowKey)) continue
      exhaustedHeads.delete(headRowKey)
      changed = true
    }
    if (changed) publishExhaustedHeads()
  }

  function cancelRetries(exceptSnapshotKey?: string) {
    for (const [snapshotKey, timer] of retryTimers) {
      if (snapshotKey === exceptSnapshotKey) continue
      clearTimeout(timer)
      retryTimers.delete(snapshotKey)
    }
  }

  async function attempt(input: {
    scope?: { workspaceId: string; conversationId: string }
    snapshotKey: string
    headRowKey: string
    pendingRowCount: number
    claimedRowCount: number
    runActive: boolean
    runNextQueuedPrompt: () => Promise<AgentChatQueueDrainOutcome>
  }, attemptNumber: number): Promise<boolean> {
    if (
      disposed ||
      currentSnapshotKey !== input.snapshotKey ||
      handled.has(input.snapshotKey) ||
      inFlight.has(input.snapshotKey) ||
      exhaustedHeads.has(input.headRowKey)
    ) return false
    inFlight.add(input.snapshotKey)
    try {
      const outcome = normalizeAgentChatQueueDrainOutcome(
        await input.runNextQueuedPrompt().catch(() => false),
      )
      if (outcome === "admitted") {
        handled.add(input.snapshotKey)
        attemptsByHead.delete(input.headRowKey)
        cancelRetries()
        return true
      }
      if (outcome === "terminal") {
        // The user must act (fix the binding, edit the row, Retry). Never a
        // retry, never a claim/release flip: settle Failed once and hold it.
        attemptsByHead.set(input.headRowKey, maxAttempts)
        exhaustedHeads.add(input.headRowKey)
        terminalHeads.add(input.headRowKey)
        publishExhaustedHeads()
        cancelRetries()
        if (input.scope) await options.onExhaustedScope?.(input.scope)
        return false
      }
      const headAttempts = (attemptsByHead.get(input.headRowKey) ?? 0) + 1
      attemptsByHead.set(input.headRowKey, headAttempts)
      if (headAttempts >= maxAttempts) {
        // Spent. The row stays pending and visible, the failure the send path
        // reported stays on screen, and the user can still send it by hand --
        // all of which beats a queue that silently retries until the app is
        // closed. A different head resets the budget.
        exhaustedHeads.add(input.headRowKey)
        publishExhaustedHeads()
        cancelRetries()
        if (input.scope) await options.onExhaustedScope?.(input.scope)
        return false
      }
      if (
        !disposed &&
        currentSnapshotKey === input.snapshotKey &&
        attemptNumber < maxAttempts
      ) {
        const timer = setTimeout(() => {
          retryTimers.delete(input.snapshotKey)
          void attempt(input, attemptNumber + 1)
        }, retryDelayMs)
        retryTimers.set(input.snapshotKey, timer)
      }
      return false
    } finally {
      inFlight.delete(input.snapshotKey)
    }
  }

  return {
    async admit(input: {
      scope?: { workspaceId: string; conversationId: string }
      snapshotKey: string
      headRowKey: string
      pendingRowCount: number
      claimedRowCount: number
      runActive: boolean
      runNextQueuedPrompt: () => Promise<AgentChatQueueDrainOutcome>
    }) {
      if (disposed) return false
      if (currentHeadRowKey !== input.headRowKey) {
        // A genuinely different head is new work, not a retry of the refused
        // one: it starts with a full budget.
        currentHeadRowKey = input.headRowKey
        clearHeadBudgets()
      }
      if (currentSnapshotKey !== input.snapshotKey) {
        currentSnapshotKey = input.snapshotKey
        cancelRetries()
      }
      if (
        input.pendingRowCount === 0 ||
        input.claimedRowCount !== 0 ||
        input.runActive
      ) {
        handled.add(input.snapshotKey)
        cancelRetries()
        return false
      }
      if (
        handled.has(input.snapshotKey) ||
        inFlight.has(input.snapshotKey) ||
        retryTimers.has(input.snapshotKey) ||
        exhaustedHeads.has(input.headRowKey)
      ) return false
      return attempt(input, 1)
    },
    /**
     * The user pressed Retry on a failed row: forget its spent budget so the
     * next snapshot may drain it again with a full budget. Snapshot keys
     * already handled stay handled -- the caller refreshes the authority,
     * which hands a new key.
     */
    forgetHead(headRowKey: string) {
      if (disposed) return
      attemptsByHead.delete(headRowKey)
      terminalHeads.delete(headRowKey)
      if (!exhaustedHeads.delete(headRowKey)) return
      publishExhaustedHeads()
    },
    isHeadExhausted(headRowKey: string) {
      return exhaustedHeads.has(headRowKey)
    },
    isHeadTerminal(headRowKey: string) {
      return terminalHeads.has(headRowKey)
    },
    dispose() {
      disposed = true
      currentSnapshotKey = null
      currentHeadRowKey = null
      attemptsByHead.clear()
      exhaustedHeads.clear()
      terminalHeads.clear()
      cancelRetries()
    },
  }
}
