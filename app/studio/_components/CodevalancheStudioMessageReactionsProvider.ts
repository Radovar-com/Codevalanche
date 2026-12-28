"use client"

import { createContext, createElement, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { showToast } from "@/components/ui/toast"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "@/lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspaceConversationReactionsRequests as requests } from "@/lib/generated/contracts/workspace-routes/index.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { readCodevalancheAgentRunSteps, subscribeCodevalancheAgentRunSteps } from "./codevalancheAgentRunStepsStore"
import {
  changeCodevalancheMessageReactions, isCodevalancheReactionTool, reactionChange, readReactionReply,
  type CodevalancheMessageReaction, type ReactedConversation, type ReactionChange,
} from "./codevalancheMessageReactions.ts"

const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
const NONE: readonly CodevalancheMessageReaction[] = []
type ShownReactions = { scope: ReactedConversation | null; saved: readonly CodevalancheMessageReaction[]; pending: ReactionChange[] }
type Reactions = Readonly<{
  list: readonly CodevalancheMessageReaction[]
  change: (change: ReactionChange) => void
}>
export const ReactionsContext = createContext<Reactions | null>(null)

/** How many reactions the live run has finished, so the chat reads them when they happen and never polls. */
function useAgentReactionCount(runId: string | null): number {
  const subscribe = useCallback((listener: () => void) => runId ? subscribeCodevalancheAgentRunSteps(runId, listener) : () => {}, [runId])
  const read = useCallback(() => readCodevalancheAgentRunSteps(runId).snapshot?.steps
    .filter(step => step.status !== "running" && isCodevalancheReactionTool(step.toolName)).length ?? 0, [runId])
  return useSyncExternalStore(subscribe, read, read)
}

/** The open conversation's reactions: read when it opens and when a run starts, reacts or ends. */
export function CodevalancheStudioMessageReactionsProvider({ workspaceId, conversationId, liveRunId, children }: {
  workspaceId: string | null
  conversationId: string | null
  liveRunId: string | null
  children: ReactNode
}) {
  // A new visit to the same conversation must not adopt a previous visit's callbacks.
  const scope = useMemo(() => workspaceId?.trim() && conversationId?.trim() &&
    workspaceId.isWellFormed() && conversationId.isWellFormed() ? { workspaceId, conversationId } : null,
  [workspaceId, conversationId])
  const active = useRef(scope)
  const [state, setState] = useState<ShownReactions>({ scope: null, saved: NONE, pending: [] })
  const agentReactions = useAgentReactionCount(liveRunId)
  const turn = useRef(0)
  const saving = useRef(new Map<string, Promise<void>>())

  useEffect(() => {
    active.current = scope
    return () => { active.current = null }
  }, [scope])

  useEffect(() => {
    if (!scope) return
    const controller = new AbortController(), mine = ++turn.current
    const { path, method } = requests.GET(scope.workspaceId, scope.conversationId)
    // Wait only for this conversation's writes. Another tab's pending save cannot block its read.
    void (saving.current.get(path) ?? Promise.resolve()).then(async () => {
      if (controller.signal.aborted || turn.current !== mine) return
      const response = await requestRouteWithin(path, { method, cache: "no-store", signal: controller.signal })
      const saved = await readReactionReply(response, scope)
      if (saved && !controller.signal.aborted && turn.current === mine) setState({ scope, saved, pending: [] })
    }).catch(() => {})
    return () => controller.abort()
  }, [scope, liveRunId, agentReactions])

  const change = useCallback<Reactions["change"]>(input => {
    if (!scope || active.current !== scope) return
    const failed = () => showToast({ kind: "error", message: studioT("studio.reactions.saveFailed") })
    const next = reactionChange.safeParse(input).data
    if (!next) return failed()
    ++turn.current
    const { path, method } = requests.PATCH(scope.workspaceId, scope.conversationId)
    setState(current => current.scope === scope
      ? { ...current, pending: [...current.pending, next] } : { scope, saved: NONE, pending: [next] })
    // Keep confirmed rows separate so two lost opposite clicks cannot invent a reaction.
    const queue = saving.current
    const write: Promise<void> = (queue.get(path) ?? Promise.resolve()).then(async () => {
      const saved = await requestRouteWithin(path, {
        method, cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(next),
      }).then(response => readReactionReply(response, scope, next)).catch(() => null)
      if (active.current !== scope) return
      setState(current => current.scope === scope ? {
        scope, saved: saved ?? current.saved, pending: current.pending.filter(item => item !== next),
      } : current)
      if (!saved) failed()
    }).finally(() => {
      if (queue.get(path) === write) queue.delete(path)
    })
    queue.set(path, write)
  }, [scope])

  const list = useMemo(() => state.scope === scope
    ? state.pending.reduce(changeCodevalancheMessageReactions, state.saved) : NONE, [scope, state])
  const value = useMemo(() => ({ list, change }), [list, change])
  return createElement(ReactionsContext.Provider, { value }, children)
}
