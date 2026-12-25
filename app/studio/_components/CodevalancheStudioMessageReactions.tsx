"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"

import { AnchoredPopover } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import { SmilePlus } from "@/components/ui/icons"
import { ReactionChips, ReactionPicker } from "@/components/ui/reactions"
import { showToast } from "@/components/ui/toast"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "@/lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspaceConversationReactionsRequests } from "@/lib/generated/contracts/workspace-routes/index.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import { readCodevalancheAgentRunSteps, subscribeCodevalancheAgentRunSteps } from "./codevalancheAgentRunStepsStore"
import {
  CODEVALANCHE_MESSAGE_REACTION_EMOJI,
  CODEVALANCHE_MESSAGE_REACTION_NAMES,
  changeCodevalancheMessageReactions,
  isCodevalancheReactionTool,
  readCodevalancheMessageReactions,
  type CodevalancheMessageReaction,
  type CodevalancheMessageReactionName,
} from "./codevalancheMessageReactions.ts"

const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
const NONE: readonly CodevalancheMessageReaction[] = []
const NAME_KEYS: Record<CodevalancheMessageReactionName, CodevalancheStudioLocaleKey> = {
  like: "studio.reactions.like", heart: "studio.reactions.heart", celebrate: "studio.reactions.celebrate", eyes: "studio.reactions.eyes",
  laugh: "studio.reactions.laugh", thanks: "studio.reactions.thanks", fire: "studio.reactions.fire", dislike: "studio.reactions.dislike",
}

type Reactions = Readonly<{
  list: readonly CodevalancheMessageReaction[]
  change: (change: { target: string; emoji: CodevalancheMessageReactionName; on: boolean; excerpt: string }) => void
}>
const ReactionsContext = createContext<Reactions | null>(null)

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
  const conversation = workspaceId && conversationId ? JSON.stringify([workspaceId, conversationId]) : null
  const [state, setState] = useState<{ conversation: string | null; list: readonly CodevalancheMessageReaction[] }>({ conversation: null, list: NONE })
  const agentReactions = useAgentReactionCount(liveRunId)
  // An answer that left before a newer click or read never replaces what that one shows.
  const turn = useRef(0)
  const saving = useRef<Promise<unknown>>(Promise.resolve())

  useEffect(() => {
    if (!workspaceId || !conversationId) return
    const controller = new AbortController(), mine = ++turn.current
    const { path, method } = codevalancheWorkspaceConversationReactionsRequests.GET(workspaceId, conversationId)
    // A read that fails (a conversation not written yet) leaves what is shown.
    void requestRouteWithin(path, { method, cache: "no-store", signal: controller.signal })
      .then(async response => response.ok ? readCodevalancheMessageReactions(await response.json()) : null)
      .then(list => { if (list && turn.current === mine) setState({ conversation, list }) })
      .catch(() => {})
    return () => controller.abort()
  }, [workspaceId, conversationId, conversation, liveRunId, agentReactions])

  const change = useCallback<Reactions["change"]>(next => {
    if (!workspaceId || !conversationId) return
    const mine = ++turn.current
    const show = (on: boolean) => setState(current => ({
      conversation, list: changeCodevalancheMessageReactions(current.conversation === conversation ? current.list : NONE, { ...next, on }),
    }))
    show(next.on)
    const { path, method } = codevalancheWorkspaceConversationReactionsRequests.PATCH(workspaceId, conversationId)
    // A refused or lost save takes the reaction back and says so once.
    const undo = () => {
      setState(current => current.conversation !== conversation ? current
        : { conversation, list: changeCodevalancheMessageReactions(current.list, { ...next, on: !next.on }) })
      showToast({ kind: "error", message: studioT("studio.reactions.saveFailed") })
    }
    // One after another, so quick clicks are saved in the order they were made.
    saving.current = saving.current.then(async () => {
      const response = await requestRouteWithin(path, {
        method, cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(next),
      })
      const list = response.ok ? readCodevalancheMessageReactions(await response.json()) : null
      if (!list) return undo()
      if (turn.current === mine) setState({ conversation, list })
    }).catch(undo)
  }, [workspaceId, conversationId, conversation])

  const list = state.conversation === conversation ? state.list : NONE
  const value = useMemo(() => ({ list, change }), [list, change])
  return <ReactionsContext.Provider value={value}>{children}</ReactionsContext.Provider>
}

/** The emoji under one message: the person's own can be taken back, the agent's only read. */
export function CodevalancheStudioMessageReactionChips({ target, align }: { target: string; align: "start" | "end" }) {
  const reactions = useContext(ReactionsContext)
  const shown = reactions?.list.filter(row => row.target === target) ?? []
  if (!reactions || !shown.length) return null
  return <ReactionChips align={align} className="mt-[var(--cv-space-2)]" reactions={shown.map(row => {
    const name = studioT(NAME_KEYS[row.emoji])
    return {
      id: `${row.by}-${row.emoji}`,
      emoji: CODEVALANCHE_MESSAGE_REACTION_EMOJI[row.emoji],
      label: studioT(row.by === "agent" ? "studio.reactions.fromAgent" : "studio.reactions.fromYou", { reaction: name }),
      onRemove: row.by === "user" ? () => reactions.change({ target, emoji: row.emoji, on: false, excerpt: "" }) : undefined,
    }
  })} />
}

/**
 * The first 400 UTF-16 units of the answer, never half a character: a lone
 * surrogate (an emoji cut in two) makes the request body invalid JSON for the
 * engine, and the reaction could never be saved.
 */
function excerptBeginning(text: string): string {
  return text.slice(0, 400).replace(/[\uD800-\uDBFF]$/u, "").toWellFormed()
}

/** The quiet smiley among an answer's actions. */
export function CodevalancheStudioMessageReactionButton({ target, excerpt, buttonClass, iconClass }: {
  target: string
  /** The answer's words; the engine keeps only their beginning. */
  excerpt: string
  buttonClass: string
  iconClass: string
}) {
  const reactions = useContext(ReactionsContext)
  if (!reactions) return null
  const mine = new Set(reactions.list.filter(row => row.by === "user" && row.target === target).map(row => row.emoji))
  const label = studioT("studio.reactions.add")
  return (
    <AnchoredPopover label={label} openOnHover={false} className="w-auto" testId="studio-chat-reaction-picker" content={({ close }) => (
      <ReactionPicker
        options={CODEVALANCHE_MESSAGE_REACTION_NAMES.map(name => ({
          id: name, emoji: CODEVALANCHE_MESSAGE_REACTION_EMOJI[name], label: studioT(NAME_KEYS[name]), selected: mine.has(name),
        }))}
        onPick={id => {
          const emoji = id as CodevalancheMessageReactionName
          reactions.change({ target, emoji, on: !mine.has(emoji), excerpt: excerptBeginning(excerpt) })
          close()
        }}
      />
    )}>
      <Button variant="ghost" size="icon-xs" type="button" className={buttonClass} aria-label={label} title={label}>
        <SmilePlus aria-hidden="true" className={iconClass} />
      </Button>
    </AnchoredPopover>
  )
}
