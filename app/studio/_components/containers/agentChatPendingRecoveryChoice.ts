import { useState } from "react"

export type AgentChatPendingRecoveryScope = Readonly<{
  conversationKey: string
  runId: string
}>

export function useAgentChatPendingRecoveryChoices<T>() {
  const [, setRevision] = useState(0)
  const [choices] = useState(() => createAgentChatPendingRecoveryChoiceController<T>(
    () => setRevision((revision) => revision + 1),
  ))
  return choices
}

export async function recoverAgentChatPendingChoice<T>(input: {
  decision: "continue" | "verify" | "repeat" | "stop"
  conversationKey: string
  currentConversationKey: string
  interruptedRunId: string | null
  pendingRecoveryChoices: ReturnType<typeof createAgentChatPendingRecoveryChoiceController<T>>
  recover: (decision: "continue" | "verify" | "repeat" | "stop", runId?: string) => Promise<T>
}): Promise<T | undefined> {
  if (input.currentConversationKey !== input.conversationKey) return
  if (input.decision === "continue" && input.interruptedRunId) {
    return input.pendingRecoveryChoices.beginContinue({
      conversationKey: input.conversationKey, runId: input.interruptedRunId,
    }, (runId) => input.recover("continue", runId))
  }
  if (input.decision === "stop") {
    const stop = input.pendingRecoveryChoices.stopPending(input.conversationKey,
      (runId) => input.recover("stop", runId))
    if (stop) return stop
  }
  return input.recover(input.decision)
}

/** Keeps a recovery Continue's exact interrupted run address until it answers. */
export function createAgentChatPendingRecoveryChoiceController<T>(
  onPendingChange: (conversationKey: string, pending: boolean) => void,
) {
  type Attempt = {
    scope: AgentChatPendingRecoveryScope
    continuePromise: Promise<T>
    stopPromise: Promise<T> | null
  }
  const attempts = new Map<string, Attempt>()

  return {
    hasPending(conversationKey: string): boolean {
      return attempts.has(conversationKey)
    },
    pendingScope(conversationKey: string): AgentChatPendingRecoveryScope | null {
      return attempts.get(conversationKey)?.scope ?? null
    },
    beginContinue(scope: AgentChatPendingRecoveryScope, request: (runId: string) => Promise<T>): Promise<T> {
      const existing = attempts.get(scope.conversationKey)
      if (existing) return existing.continuePromise
      const attempt: Attempt = { scope, continuePromise: Promise.resolve(undefined as T) as Promise<T>, stopPromise: null }
      attempts.set(scope.conversationKey, attempt)
      onPendingChange(scope.conversationKey, true)
      let requested: Promise<T>
      try {
        requested = request(scope.runId)
      } catch (error) {
        requested = Promise.reject(error)
      }
      attempt.continuePromise = requested.finally(async () => {
        // Keep the command pending until a Stop that overtook admission also
        // settles; otherwise the row can offer Continue again mid-Stop.
        if (attempt.stopPromise) await attempt.stopPromise.catch(() => undefined)
        if (attempts.get(scope.conversationKey) !== attempt) return
        attempts.delete(scope.conversationKey)
        onPendingChange(scope.conversationKey, false)
      })
      return attempt.continuePromise
    },
    stopPending(conversationKey: string, request: (runId: string) => Promise<T>): Promise<T> | null {
      const attempt = attempts.get(conversationKey)
      if (!attempt) return null
      if (attempt.stopPromise) return attempt.stopPromise
      try {
        attempt.stopPromise = request(attempt.scope.runId)
      } catch (error) {
        attempt.stopPromise = Promise.reject(error)
      }
      return attempt.stopPromise
    },
  }
}
