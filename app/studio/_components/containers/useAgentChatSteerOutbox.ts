"use client"
import { useEffect, useRef, useState } from "react"
import { createAgentChatSteerUiRuntime, type AgentChatSteerUiState } from "./agentChatSteerUiRuntime"
import type { CodevalancheComposerSteerAttempt, CodevalancheComposerSteerDelivery } from "@/lib/ai/codevalancheComposerFollowUpContract"

/** The production caller owns lifecycle/current selection; persistence and wire
 * receipt validation remain the actual L4/Sol1 modules. */
export function useAgentChatSteerOutbox(scope: object, state: AgentChatSteerUiState | null) {
  const latest = useRef({ scope, state }); latest.current = { scope, state }
  const runtime = useRef<{ scope: object; outbox: ReturnType<typeof createAgentChatSteerUiRuntime> } | null>(null)
  const [recovering, setRecovering] = useState(true)
  const revision = JSON.stringify(state && [state.identity, state.canUseRun(state.identity.runId ?? "")])
  useEffect(() => {
    let current = true
    if (!state) {
      runtime.current?.outbox.dispose(); runtime.current = null
      setRecovering(false)
      return () => { current = false }
    }
    setRecovering(true)
    try {
      runtime.current ??= { scope, outbox: createAgentChatSteerUiRuntime({
        current: () => latest.current.state!,
        isScopeCurrent: () => latest.current.scope === scope && latest.current.state !== null,
      }) }
      void runtime.current.outbox.recover().catch(() => {
        if (current) latest.current.state?.onUnknown()
      }).finally(() => { if (current) setRecovering(false) })
    } catch {
      latest.current.state?.onUnknown(); setRecovering(false)
    }
    return () => { current = false }
  }, [revision, scope])
  useEffect(() => () => { runtime.current?.outbox.dispose(); runtime.current = null }, [scope])
  return {
    /**
     * Older intents are still being reconciled. Informational only (B3): a
     * steer sent meanwhile waits behind that reconciliation in its run's line
     * inside the runtime; neither Send nor the submit is held by it any more.
     */
    recovering,
    // Without a live binding (the run's first moments) or before the outbox exists, nothing leaves
    // this tab: a definite "refused" sends the words to the queue. RETIRED HERE (1.1.80.2):
    // "indeterminate" kept them on their row as "Checking..." for ever, never delivered or queued.
    // A re-check of a message that already left this tab is the opposite case: with its conversation
    // closed nobody can say, and "refused" here queued words the agent may already have.
    submit: (attempt: CodevalancheComposerSteerAttempt, options?: { resend?: boolean }): Promise<CodevalancheComposerSteerDelivery> =>
      state && runtime.current?.scope === scope ? runtime.current.outbox.submit(attempt, options) : Promise.resolve(options?.resend ? "indeterminate" : "refused"),
    letGo: (attempt: CodevalancheComposerSteerAttempt): void => {
      if (state && runtime.current?.scope === scope) void runtime.current.outbox.letGo(attempt)
    },
  }
}
