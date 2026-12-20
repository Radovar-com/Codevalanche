export const CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE =
  "Codevalanche Studio context changed before this run finished."

export type StudioRunContextIdentity = {
  workspaceId: string
  conversationId: string
  conversationKey: string
}

export function isStudioRunContextCurrent(
  runContext: StudioRunContextIdentity,
  currentContext: StudioRunContextIdentity,
): boolean {
  return currentContext.workspaceId === runContext.workspaceId &&
    currentContext.conversationId === runContext.conversationId &&
    currentContext.conversationKey === runContext.conversationKey
}

export function abortStudioRunContextIfStale(input: {
  runContext: StudioRunContextIdentity
  currentContext: StudioRunContextIdentity
  controller: AbortController
}): boolean {
  if (isStudioRunContextCurrent(input.runContext, input.currentContext)) return false
  input.controller.abort(CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE)
  return true
}

export function throwIfStudioRunContextStale(input: {
  runContext: StudioRunContextIdentity
  currentContext: StudioRunContextIdentity
  controller: AbortController
}): void {
  if (
    input.controller.signal.aborted &&
    input.controller.signal.reason === CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE
  ) {
    throw new DOMException(CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE, "AbortError")
  }
  if (abortStudioRunContextIfStale(input)) {
    throw new DOMException(CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE, "AbortError")
  }
}
