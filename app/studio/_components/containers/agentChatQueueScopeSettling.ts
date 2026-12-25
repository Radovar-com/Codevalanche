import {
  awaitAgentChatQueueAuthorityScopeSettled,
  runAgentChatQueueScopeFencedContinuation,
  type AgentChatQueueAuthorityScope,
} from "./agentChatQueueAuthorityClient.ts"

/**
 * THE SEND THAT ARRIVES WHILE THE CONVERSATION IS STILL BEING CREATED.
 *
 * A first message in a new conversation starts its run and materializes the
 * draft conversation into a real one, so for a moment the authority's scope
 * moves from `draft-new` to `cwc_idem_…`. A follow-up typed inside that window
 * was captured against the OLD scope, the fence saw the new one and refused —
 * before `continueInScope` had posted anything. The sidecar therefore saw no
 * request at all, and the caller got a bare `false`. The message was lost
 * (lane H99's finding, 22 Sep 2026).
 *
 * The fence is right: a request must never be posted into a scope that is no
 * longer the user's. What was missing is the second half — waiting for the
 * scope to settle and then doing the work where it actually belongs.
 *
 * EXACTLY ONCE, BY CONSTRUCTION. `runAgentChatQueueScopeFencedContinuation`
 * returns `stale` only from the check it makes BEFORE calling
 * `continueInScope`, so a retry can only follow an attempt that posted nothing.
 * There is no second attempt after a request has been made.
 */
export async function runAgentChatQueueScopeSettlingContinuation<T>(input: {
  /** The fenced attempt the caller already made. It is the only one that may have posted. */
  first: { status: "stale" } | { status: "continued"; scope: AgentChatQueueAuthorityScope; value: T }
  readCurrentScope: () => AgentChatQueueAuthorityScope
  prepare: (scope: AgentChatQueueAuthorityScope) => Promise<void>
  continueInScope: (scope: AgentChatQueueAuthorityScope) => Promise<T>
  /** Whether the work belongs where the scope settled: another conversation the person opened is not its own. */
  belongsIn?: (settled: AgentChatQueueAuthorityScope) => boolean
  settleTimeoutMs?: number
  settlePollMs?: number
  wait?: (delayMs: number) => Promise<void>
  now?: () => number
}): Promise<
  | { status: "stale"; settled: boolean }
  | { status: "continued"; scope: AgentChatQueueAuthorityScope; value: T; retried: boolean }
> {
  const first = input.first
  if (first.status === "continued") return { ...first, retried: false }
  const settled = await awaitAgentChatQueueAuthorityScopeSettled({
    readCurrentScope: input.readCurrentScope,
    timeoutMs: input.settleTimeoutMs,
    pollMs: input.settlePollMs,
    wait: input.wait,
    now: input.now,
  })
  if (!settled) return { status: "stale", settled: false }
  if (input.belongsIn?.(settled) === false) return { status: "stale", settled: true }
  const second = await runAgentChatQueueScopeFencedContinuation({
    capturedScope: settled,
    readCurrentScope: input.readCurrentScope,
    prepare: input.prepare,
    continueInScope: input.continueInScope,
  })
  if (second.status === "continued") return { ...second, retried: true }
  return { status: "stale", settled: true }
}
