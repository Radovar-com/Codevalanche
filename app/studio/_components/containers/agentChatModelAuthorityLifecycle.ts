export type AgentChatModelAuthorityLifecycleFence = {
  authoritySignal: AbortSignal
  isModelAuthorityCurrent: () => boolean
  /** A dispatched run outlives which conversation is currently rendered. */
  isRunOwned?: () => boolean
}

function shouldKeepOwnedRun(fence: AgentChatModelAuthorityLifecycleFence) {
  return fence.isRunOwned?.() === true
}

export function bindAgentChatModelAuthorityLifecycleController(
  fence: AgentChatModelAuthorityLifecycleFence,
  controller: AbortController,
) {
  const abort = () => {
    if (shouldKeepOwnedRun(fence)) return
    if (!controller.signal.aborted) {
      controller.abort(new DOMException("Model authority changed during the active run.", "AbortError"))
    }
  }
  if (fence.authoritySignal.aborted || !fence.isModelAuthorityCurrent()) {
    abort()
    return () => undefined
  }
  fence.authoritySignal.addEventListener("abort", abort, { once: true })
  return () => fence.authoritySignal.removeEventListener("abort", abort)
}

export function abortAgentChatLifecycleIfModelAuthorityStale(
  fence: AgentChatModelAuthorityLifecycleFence,
  controller: AbortController,
) {
  if (shouldKeepOwnedRun(fence)) return false
  if (!fence.authoritySignal.aborted && fence.isModelAuthorityCurrent()) return false
  if (!controller.signal.aborted) {
    controller.abort(new DOMException("Model authority changed during the active run.", "AbortError"))
  }
  return true
}
