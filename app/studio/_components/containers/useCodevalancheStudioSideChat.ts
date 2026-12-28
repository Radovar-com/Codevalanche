"use client"

import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { readCreatedConversation } from "../../../../lib/generated/contracts/workspace-routes/chat-replies.ts"
import { readConversationHistoryResponse } from "../../../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import { requestCodevalancheRoute } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import {
  codevalancheCreateWorkspaceConversationRequest,
  codevalancheForkWorkspaceConversationRequest,
  codevalancheRoutePath,
} from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react"

import type {
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceConversationReport,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import {
  CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT,
  readCodevalancheStudioNewChatRequestedWorkspaceId,
} from "../codevalancheStudioNewChatEvent.ts"
import { isCodevalancheStudioConversationDraftHandoff } from "../codevalancheStudioConversationPanes.ts"
import {
  CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY,
  addCodevalancheStudioSideChatTab,
  closeCodevalancheStudioSideChatTab,
  dropCodevalancheStudioSideChatSpare,
  forgetCodevalancheStudioSideChatConversation,
  handOffCodevalancheStudioSideChatTabs,
  peekCodevalancheStudioSideChatClosed,
  peekCodevalancheStudioSideChatSpare,
  readCodevalancheStudioSideChatTabs,
  releaseCodevalancheStudioSideChatConversationTabs,
  resolveCodevalancheStudioSideChatActiveTab,
  resolveCodevalancheStudioSideChatNeighbour,
  selectCodevalancheStudioSideChatConversationTabs,
  writeCodevalancheStudioSideChatTabs,
  type CodevalancheStudioSideChatTabs,
} from "../codevalancheStudioSideChatTabs.ts"
import {
  applyStudioConversationHistoryCompletion,
  mergeStudioConversationHistoryPage,
  type StudioSelectedWorkspacePayload,
} from "./studioConversationResource.ts"
import { useStudioConversationHistory, type StudioConversationHistoryLoad } from "./useStudioConversationHistory.ts"

// Known transport failures and HTTP statuses choose the localized recovery copy.
function presentCodevalancheStudioSideChatError(
  operation: "load" | "start",
  status?: number,
  error?: unknown,
): string {
  if (status === 401) return studioT("studio.sideChat.sessionRequired")
  if (status === 403) return studioT("studio.sideChat.accessDenied")
  if (status === 429) return studioT("studio.sideChat.rateLimited")
  if (error instanceof Error && "code" in error && error.code === "native_request_timeout") {
    return studioT("studio.failure.appBusy")
  }
  if (error instanceof Error && [
    "Failed to fetch",
    "NetworkError when attempting to fetch resource.",
    "Network request failed",
  ].includes(error.message)) return studioT("studio.sideChat.connectionLost")
  return studioT(operation === "load" ? "studio.sideChat.loadFailed" : "studio.sideChat.startFailed")
}

const SIDE_CHAT_CONVERSATION_TITLE = "Side chat"

async function readSideChatCreation(response: Response, workspaceId: string, source?: string) {
  // A body timeout after successful headers must still propagate to the owner.
  const value: unknown = await response.json().catch((error: unknown) => {
    if (response.ok) throw error
    return null
  })
  return readCreatedConversation(response.ok, value, { workspaceId, source, sideChat: true }, response.status)
}

type CodevalancheStudioSideChatActivationState = {
  isActivated: boolean
  requestId: number
}

type CodevalancheStudioSideChatActivationAction = {
  type: "activate" | "deactivate" | "workspace-changed"
}

const CODEVALANCHE_STUDIO_SIDE_CHAT_INITIAL_ACTIVATION: CodevalancheStudioSideChatActivationState = {
  isActivated: false,
  requestId: 0,
}

export function reduceCodevalancheStudioSideChatActivation(
  state: CodevalancheStudioSideChatActivationState,
  action: CodevalancheStudioSideChatActivationAction,
): CodevalancheStudioSideChatActivationState {
  if (action.type === "deactivate") {
    if (!state.isActivated) return state
    return { ...state, isActivated: false }
  }
  if (action.type === "workspace-changed" && !state.isActivated) return state
  return {
    isActivated: true,
    requestId: state.requestId + 1,
  }
}

export function planCodevalancheStudioSideChatActivation(input: {
  activation: CodevalancheStudioSideChatActivationState
  workspaceId: string | null
  conversationId: string | null
  hasError: boolean
}): "idle" | "resolve" | "reload" {
  if (!input.activation.isActivated || !input.workspaceId) return "idle"
  if (!input.conversationId) return "resolve"
  return input.hasError ? "reload" : "idle"
}

function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/** What the server answered when it copied a side chat: enough to say what it is a copy of. */
export type CodevalancheStudioSideChatRecord = {
  readonly id: string
  readonly title: string
  readonly sideChat?: boolean
  readonly forkedFromConversationId?: string | null
  readonly forkedFromRunId?: string | null
  readonly forkedAt?: string | null
}

export type CodevalancheStudioSideChatController = {
  /** Side chats this window copied, by id, until the project's list carries them. */
  records: Readonly<Record<string, CodevalancheStudioSideChatRecord>>
  /** The side chats of the conversation on screen, in tab order (conversation ids). */
  tabs: readonly string[]
  /** The side chat on screen. */
  conversationId: string | null
  report: CodevalancheWorkspaceConversationReport | null
  agentLoopHistory: CodevalancheWorkspaceAgentLoopRun[]
  /** The report carries the newest entries only; this reads the older ones, as in the main chat. */
  history: StudioConversationHistoryLoad
  isLoading: boolean
  error: string | null
  /** Resolves (or creates) the side chat on screen; the retry after an error. */
  activate: () => void
  refresh: () => void
  /** "+": a new side chat, a copy of the conversation on screen (a New task's: an unused spare one first), shown at once. */
  addTab: () => void
  /** "Side chat from here": a copy of the conversation up to that message. */
  addTabFromMessage: (messageId: string) => void
  selectTab: (conversationId: string) => void
  /** Opens an existing conversation in this pane, without creating a new thread. */
  openConversation: (conversationId: string) => void
  /** Closes a tab; false when it was the last one (the pane then closes). */
  closeTab: (conversationId: string) => boolean
}

type LoadedReport = {
  conversationId: string
  report: CodevalancheWorkspaceConversationReport
  agentLoopHistory: CodevalancheWorkspaceAgentLoopRun[]
}

// The existing history merger reads only the conversation's address and its report.
function sideChatHistoryPayload(workspaceId: string, loaded: LoadedReport): StudioSelectedWorkspacePayload {
  return { workspace: { id: workspaceId }, selectedConversationId: loaded.conversationId, conversationReport: loaded.report } as StudioSelectedWorkspacePayload
}

/** A report read again keeps the older entries the person already brought back. */
function keepSideChatHistory(workspaceId: string, previous: LoadedReport | null, next: LoadedReport): LoadedReport {
  if (previous?.conversationId !== next.conversationId) return next
  const merged = applyStudioConversationHistoryCompletion(sideChatHistoryPayload(workspaceId, next), {
    workspaceId, conversationId: next.conversationId,
    slice: { selectedConversationId: next.conversationId, selectedConversationArchived: false, startProvenance: null,
      conversationReport: previous.report, agentLoopHistory: previous.agentLoopHistory },
  })
  return merged ? { ...next, report: merged.conversationReport } : next
}

/**
 * Owns the side chats of the conversation on screen (owner, 14 Oct 2026: the
 * Side chat pane has tabs, "+" adds one; owner, 14 Oct 2026 afternoon: they
 * are that conversation's own, and another conversation has its own or none).
 *
 * Each side chat is a real workspace conversation - not a scratch buffer - so
 * it survives reloads and joins the conversation list with its first message.
 * Nothing is created until the person actually opens the Side chat pane (or
 * presses "+"). Which tab is on screen is the pane's (`activeTabId`), kept
 * with the conversation's panes. A New task's side chats go with the
 * conversation it becomes; a New task asked for again starts with none.
 */
export function useCodevalancheStudioSideChat(input: {
  workspaceId: string | null
  isActive: boolean
  activeTabId?: string | null
  onActiveTabChange?: (conversationId: string | null) => void
  /** The conversation on screen, whose side chats these are; the draft id (or null) for a New task. */
  conversationId?: string | null
  /** The project's listed conversations: a New task becoming one that was not listed keeps its side chats. */
  conversations?: readonly { id: string }[]
}): CodevalancheStudioSideChatController {
  const workspaceId = input.workspaceId
  const owner = input.conversationId || DRAFT_WORKSPACE_CONVERSATION_ID
  const [tabsState, setTabsState] = useState<{ workspaceId: string | null; tabs: CodevalancheStudioSideChatTabs }>(
    { workspaceId: null, tabs: CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY },
  )
  const projectTabs = tabsState.workspaceId === workspaceId ? tabsState.tabs : CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY
  // The conversation last on screen: a New task that just became this one hands its side chats over.
  const listedIds = () => new Set((input.conversations ?? []).map((conversation) => conversation.id))
  const [shown, setShown] = useState(() => ({
    workspaceId, conversationId: owner, listedConversationIds: listedIds(), handoffFrom: null as string | null,
  }))
  let current = shown
  if (shown.workspaceId !== workspaceId || shown.conversationId !== owner) {
    const handoff = isCodevalancheStudioConversationDraftHandoff({
      from: shown,
      to: { workspaceId, conversationId: owner },
      toHasOwn: selectCodevalancheStudioSideChatConversationTabs(projectTabs, owner).length > 0,
    }) && selectCodevalancheStudioSideChatConversationTabs(projectTabs, shown.conversationId).length > 0
    current = { workspaceId, conversationId: owner, listedConversationIds: listedIds(), handoffFrom: handoff ? shown.conversationId : null }
    setShown(current)
  }
  const handoffFrom = current.handoffFrom
  const ownTabs = selectCodevalancheStudioSideChatConversationTabs(projectTabs, owner)
  // Until the move below lands, the New task's side chats are already this conversation's.
  const tabs = ownTabs.length === 0 && handoffFrom ? selectCodevalancheStudioSideChatConversationTabs(projectTabs, handoffFrom) : ownTabs
  const conversationId = resolveCodevalancheStudioSideChatActiveTab(tabs, input.activeTabId)
  const [loaded, setLoaded] = useState<LoadedReport | null>(null)
  const [records, setRecords] = useState<Readonly<Record<string, CodevalancheStudioSideChatRecord>>>({})
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [activation, dispatchActivation] = useReducer(
    reduceCodevalancheStudioSideChatActivation,
    CODEVALANCHE_STUDIO_SIDE_CHAT_INITIAL_ACTIVATION,
  )
  const resolveGenerationRef = useRef(0)
  const visibleReadRef = useRef<number | null>(null)
  const handledActivationRequestRef = useRef(0)
  const onActiveTabChangeRef = useRef(input.onActiveTabChange)
  onActiveTabChangeRef.current = input.onActiveTabChange
  // The project's side chats (the spare ones included), and the conversation on screen's tabs.
  const projectTabsRef = useRef(projectTabs)
  projectTabsRef.current = projectTabs
  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const existingConversationRef = useRef<string | null>(null)
  /** A "+" that failed: "Try again" runs it again instead of re-reading the tab on screen. */
  const failedAddRef = useRef<{ workspaceId: string; sourceMessageId: string | null } | null>(null)

  const commitTabs = useCallback((targetWorkspaceId: string, update: (current: CodevalancheStudioSideChatTabs) => CodevalancheStudioSideChatTabs) => {
    setTabsState((current) => {
      const base = current.workspaceId === targetWorkspaceId ? current.tabs : readCodevalancheStudioSideChatTabs(targetWorkspaceId, browserStorage())
      const next = update(base)
      if (next === base && current.workspaceId === targetWorkspaceId) return current
      writeCodevalancheStudioSideChatTabs(targetWorkspaceId, next, browserStorage())
      return { workspaceId: targetWorkspaceId, tabs: next }
    })
  }, [])

  useEffect(() => {
    setTabsState({ workspaceId, tabs: workspaceId ? readCodevalancheStudioSideChatTabs(workspaceId, browserStorage()) : CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY })
    setLoaded(null)
    setError(null)
    setIsLoading(false)
    failedAddRef.current = null
    resolveGenerationRef.current += 1
    dispatchActivation({ type: "workspace-changed" })
  }, [workspaceId])

  useEffect(() => {
    dispatchActivation({ type: input.isActive ? "activate" : "deactivate" })
  }, [input.isActive])

  useLayoutEffect(() => {
    if (!handoffFrom || !workspaceId || tabsState.workspaceId !== workspaceId) return
    commitTabs(workspaceId, (current) => handOffCodevalancheStudioSideChatTabs(current, handoffFrom, owner))
  }, [commitTabs, handoffFrom, owner, tabsState.workspaceId, workspaceId])

  // Only a read of the visible tab expires on navigation. A pending "+" still
  // belongs to the conversation that requested it, even after changing tabs.
  useLayoutEffect(() => {
    if (visibleReadRef.current !== resolveGenerationRef.current) return
    visibleReadRef.current = null
    resolveGenerationRef.current += 1
    setIsLoading(false)
  }, [workspaceId, owner, conversationId])

  // Another conversation on screen: an open Side chat pane shows ITS side
  // chats, and gets its first one when it has none (as for another project).
  const shownOwnerRef = useRef(owner)
  useEffect(() => {
    if (shownOwnerRef.current === owner) return
    shownOwnerRef.current = owner
    setError(null)
    dispatchActivation({ type: "workspace-changed" })
  }, [owner])

  // A New task asked for again starts with no side chats: the draft's become spare.
  useEffect(() => {
    if (typeof window === "undefined") return undefined
    const onNewTask = (event: Event) => {
      const requested = readCodevalancheStudioNewChatRequestedWorkspaceId(event)
      if (requested) commitTabs(requested, (current) => releaseCodevalancheStudioSideChatConversationTabs(current, DRAFT_WORKSPACE_CONVERSATION_ID))
    }
    window.addEventListener(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, onNewTask)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT, onNewTask)
  }, [commitTabs])

  const loadReport = useCallback(async (
    targetWorkspaceId: string,
    targetConversationId: string,
  ): Promise<"ok" | "missing" | "failed" | "used"> => {
    const generation = resolveGenerationRef.current
    const route = codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param/report", targetWorkspaceId, targetConversationId)
    const response = await requestCodevalancheRoute(route)
    if (response.status === 404) return "missing"
    const payload = readConversationHistoryResponse(response.ok, await response.json().catch(() => null),
      { workspaceId: targetWorkspaceId, conversationId: targetConversationId }, "side")
    if (generation !== resolveGenerationRef.current) return "failed"
    if (!payload.ok) {
      // The raw cause stays in the log; the person sees the localized sentence.
      globalThis.console?.warn("Codevalanche side chat load failed", payload.error)
      setError(presentCodevalancheStudioSideChatError("load", response.status))
      return "failed"
    }
    if (payload.damaged) setError(presentCodevalancheStudioSideChatError("load", response.status))
    const next = { conversationId: targetConversationId, report: payload.report, agentLoopHistory: payload.agentLoopHistory }
    setLoaded((previous) => keepSideChatHistory(targetWorkspaceId, previous, next))
    return payload.report.entries.length > 0 || payload.agentLoopHistory.length > 0 ? "used" : "ok"
  }, [])

  /**
   * A side chat to show: an unused spare one first (checked: one that got a
   * message since is an ordinary conversation now), else a new conversation.
   */
  const createSideChat = useCallback(async (
    targetWorkspaceId: string,
    generation: number,
    owner?: string | null,
    sourceMessageId?: string | null,
  ): Promise<string | null> => {
    // A conversation's side chat is a copy of it (owner, 2 Nov 2026: "btw"
    // works as in Claude): the server forks it, the agent continues its
    // session natively, and nothing flows back on its own. Only a New task,
    // which has nothing to copy yet, gets a plain (spare-first) one.
    const source = owner && owner !== DRAFT_WORKSPACE_CONVERSATION_ID ? { conversationId: owner, messageId: sourceMessageId ?? null } : null
    if (source) {
      const { path, method } = codevalancheForkWorkspaceConversationRequest(targetWorkspaceId, source.conversationId)
      const forked = await requestCodevalancheRoute(path, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sideChat: true, ...(source.messageId ? { sourceMessageId: source.messageId } : {}) }),
      })
      const forkedPayload = await readSideChatCreation(forked, targetWorkspaceId, source.conversationId)
      if (generation !== resolveGenerationRef.current) return null
      if (!forked.ok || !forkedPayload.conversation?.id) {
        // The raw cause stays in the log; the person sees the localized sentence.
        globalThis.console?.warn("Codevalanche side chat fork failed", forkedPayload.error)
        setError(presentCodevalancheStudioSideChatError("start", forked.status))
        return null
      }
      const record = { ...forkedPayload.conversation, title: forkedPayload.conversation.title ?? "" }
      // Until the project's list is read again, the pane knows what it was copied from.
      setRecords((current) => ({ ...current, [record.id]: record }))
      await loadReport(targetWorkspaceId, record.id)
      return record.id
    }
    for (;;) {
      const spare = peekCodevalancheStudioSideChatSpare(projectTabsRef.current)
      if (!spare) break
      const outcome = await loadReport(targetWorkspaceId, spare)
      if (generation !== resolveGenerationRef.current) return null
      if (outcome === "failed") return null
      if (outcome === "ok") return spare
      // Gone: forgotten everywhere. Used since: no longer a spare side chat,
      // though the conversation it was copied from may still bring it back.
      const drop = outcome === "missing" ? forgetCodevalancheStudioSideChatConversation : dropCodevalancheStudioSideChatSpare
      projectTabsRef.current = drop(projectTabsRef.current, spare)
      commitTabs(targetWorkspaceId, (current) => drop(current, spare))
    }
    const { path, method } = codevalancheCreateWorkspaceConversationRequest(targetWorkspaceId)
    const response = await requestCodevalancheRoute(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: SIDE_CHAT_CONVERSATION_TITLE, sideChat: true }),
    })
    const payload = await readSideChatCreation(response, targetWorkspaceId)
    if (generation !== resolveGenerationRef.current) return null
    if (!response.ok || !payload.conversation?.id) {
      // The raw cause stays in the log; the person sees the localized sentence.
      globalThis.console?.warn("Codevalanche side chat creation failed", payload.error)
      setError(presentCodevalancheStudioSideChatError("start", response.status))
      return null
    }
    await loadReport(targetWorkspaceId, payload.conversation.id)
    return payload.conversation.id
  }, [commitTabs, loadReport])

  const addSideChat = useCallback(async (targetWorkspaceId: string, sourceMessageId?: string | null) => {
    const generation = ++resolveGenerationRef.current
    // The conversation "+" was pressed in keeps the side chat, wherever the person is when it is ready.
    const targetOwner = ownerRef.current
    setIsLoading(true)
    setError(null)
    failedAddRef.current = null
    const failed = { workspaceId: targetWorkspaceId, sourceMessageId: sourceMessageId ?? null }
    try {
      const created = await createSideChat(targetWorkspaceId, generation, targetOwner, sourceMessageId)
      if (generation !== resolveGenerationRef.current) return
      if (!created) { failedAddRef.current = failed; return }
      commitTabs(targetWorkspaceId, (current) => addCodevalancheStudioSideChatTab(current, targetOwner, created))
      if (ownerRef.current === targetOwner) onActiveTabChangeRef.current?.(created)
    } catch (resolveError) {
      if (generation !== resolveGenerationRef.current) return
      failedAddRef.current = failed
      // The raw cause stays in the log; the person sees the localized sentence.
      globalThis.console?.warn("Codevalanche side chat creation failed", resolveError)
      setError(presentCodevalancheStudioSideChatError("start", undefined, resolveError))
    } finally {
      if (generation === resolveGenerationRef.current) setIsLoading(false)
    }
  }, [commitTabs, createSideChat])

  /**
   * Opening the pane on a conversation with no tab open: the side chat its
   * last closed tab showed comes back (owner, 3 Nov 2026: not a new copy at
   * every opening); only when there is none, or it was deleted, a new one.
   */
  const reopenSideChat = useCallback(async (targetWorkspaceId: string) => {
    const targetOwner = ownerRef.current
    const closed = peekCodevalancheStudioSideChatClosed(projectTabsRef.current, targetOwner)
    if (!closed) return addSideChat(targetWorkspaceId)
    const generation = ++resolveGenerationRef.current
    setIsLoading(true)
    setError(null)
    failedAddRef.current = null
    try {
      const outcome = await loadReport(targetWorkspaceId, closed)
      if (generation !== resolveGenerationRef.current || outcome === "failed") return
      if (outcome === "missing") {
        projectTabsRef.current = forgetCodevalancheStudioSideChatConversation(projectTabsRef.current, closed)
        commitTabs(targetWorkspaceId, (current) => forgetCodevalancheStudioSideChatConversation(current, closed))
        void addSideChat(targetWorkspaceId)
        return
      }
      commitTabs(targetWorkspaceId, (current) => addCodevalancheStudioSideChatTab(current, targetOwner, closed))
      if (ownerRef.current === targetOwner) onActiveTabChangeRef.current?.(closed)
    } catch (resolveError) {
      if (generation !== resolveGenerationRef.current) return
      // The raw cause stays in the log; the person sees the localized sentence.
      globalThis.console?.warn("Codevalanche side chat load failed", resolveError)
      setError(presentCodevalancheStudioSideChatError("load", undefined, resolveError))
    } finally {
      if (generation === resolveGenerationRef.current) setIsLoading(false)
    }
  }, [addSideChat, commitTabs, loadReport])

  const showSideChat = useCallback(async (targetWorkspaceId: string, targetConversationId: string) => {
    const generation = ++resolveGenerationRef.current
    visibleReadRef.current = generation
    setIsLoading(true)
    setError(null)
    failedAddRef.current = null
    try {
      const outcome = await loadReport(targetWorkspaceId, targetConversationId)
      if (generation !== resolveGenerationRef.current || outcome !== "missing") return
      if (existingConversationRef.current === targetConversationId) { setError(studioT("studio.sideChat.loadFailed")); return }
      // Deleted outside the pane: its tab goes, and the neighbour (or a new side chat) takes its place.
      const neighbour = resolveCodevalancheStudioSideChatNeighbour(tabsRef.current, targetConversationId)
      tabsRef.current = tabsRef.current.filter((id) => id !== targetConversationId)
      projectTabsRef.current = forgetCodevalancheStudioSideChatConversation(projectTabsRef.current, targetConversationId)
      commitTabs(targetWorkspaceId, (current) => forgetCodevalancheStudioSideChatConversation(current, targetConversationId))
      onActiveTabChangeRef.current?.(neighbour)
      if (!neighbour) void addSideChat(targetWorkspaceId)
    } catch (resolveError) {
      if (generation !== resolveGenerationRef.current) return
      // The raw cause stays in the log; the person sees the localized sentence.
      globalThis.console?.warn("Codevalanche side chat load failed", resolveError)
      setError(presentCodevalancheStudioSideChatError("load", undefined, resolveError))
    } finally {
      if (visibleReadRef.current === generation) visibleReadRef.current = null
      if (generation === resolveGenerationRef.current) setIsLoading(false)
    }
  }, [addSideChat, commitTabs, loadReport])

  // The pane is open: the tab on screen is read, and an empty project gets its first side chat.
  useEffect(() => {
    if (!input.isActive || !workspaceId || tabsState.workspaceId !== workspaceId || isLoading || error) return
    if (conversationId && loaded?.conversationId !== conversationId) void showSideChat(workspaceId, conversationId)
  }, [input.isActive, workspaceId, tabsState.workspaceId, conversationId, loaded?.conversationId, showSideChat, isLoading, error])

  useEffect(() => {
    if (activation.requestId === handledActivationRequestRef.current) return
    if (tabsState.workspaceId !== workspaceId) return
    handledActivationRequestRef.current = activation.requestId
    const plan = planCodevalancheStudioSideChatActivation({
      activation,
      workspaceId,
      conversationId,
      hasError: Boolean(error),
    })
    if (plan === "idle" || !workspaceId) return
    if (plan === "resolve") void reopenSideChat(workspaceId)
    if (plan === "reload" && conversationId) void showSideChat(workspaceId, conversationId)
  }, [activation.isActivated, activation.requestId, tabsState.workspaceId, conversationId, error, reopenSideChat, showSideChat, workspaceId])

  const activate = useCallback(() => {
    const failedAdd = failedAddRef.current
    if (failedAdd && failedAdd.workspaceId === workspaceId) { void addSideChat(failedAdd.workspaceId, failedAdd.sourceMessageId); return }
    dispatchActivation({ type: "activate" })
  }, [addSideChat, workspaceId])

  const refresh = useCallback(() => {
    if (!workspaceId || !conversationId) return
    void loadReport(workspaceId, conversationId)
  }, [conversationId, loadReport, workspaceId])

  const addTab = useCallback(() => {
    existingConversationRef.current = null
    if (workspaceId) void addSideChat(workspaceId)
  }, [addSideChat, workspaceId])

  const addTabFromMessage = useCallback((messageId: string) => {
    existingConversationRef.current = null
    if (workspaceId && messageId.trim()) void addSideChat(workspaceId, messageId.trim())
  }, [addSideChat, workspaceId])

  const selectTab = useCallback((target: string) => {
    if (!tabsRef.current.includes(target)) return
    // Another tab's failure (or a failed "+") neither describes this one nor keeps it from being read.
    setError(null)
    failedAddRef.current = null
    onActiveTabChangeRef.current?.(target)
  }, [])

  const openConversation = useCallback((target: string) => {
    if (!workspaceId || !target.trim()) return
    setError(null)
    failedAddRef.current = null
    const targetOwner = ownerRef.current
    existingConversationRef.current = target
    commitTabs(workspaceId, current => addCodevalancheStudioSideChatTab(current, targetOwner, target))
    onActiveTabChangeRef.current?.(target)
  }, [commitTabs, workspaceId])

  const closeTab = useCallback((target: string) => {
    if (!workspaceId) return false
    const neighbour = resolveCodevalancheStudioSideChatNeighbour(tabsRef.current, target)
    commitTabs(workspaceId, (current) => closeCodevalancheStudioSideChatTab(current, owner, target))
    if (target === conversationId) onActiveTabChangeRef.current?.(neighbour)
    return neighbour !== null
  }, [commitTabs, conversationId, owner, workspaceId])

  // A new tab changes editing intent immediately, before its copy is ready.
  // Keep background refreshes intact, but never expose the previous editor
  // while an explicit creation or tab selection is still resolving.
  const report = !isLoading && loaded && loaded.conversationId === conversationId ? loaded : null
  const oldest = report?.report.entries[0]
  const history = useStudioConversationHistory({
    workspaceId, conversationId: report?.conversationId ?? null,
    entriesShown: report?.report.entries.length ?? 0, entryTotal: report?.report.entryTotal ?? null,
    oldestEntryId: oldest?.id ?? null, oldestEntryCreatedAt: oldest?.createdAt ?? null,
    onPage: (answer) => setLoaded((previous) => {
      if (!previous || previous.conversationId !== answer.conversationId) return previous
      const merged = mergeStudioConversationHistoryPage(sideChatHistoryPayload(answer.workspaceId, previous), answer)
      return merged ? { ...previous, report: merged.conversationReport } : previous
    }),
  })
  return {
    records,
    tabs,
    conversationId: report ? conversationId : null,
    report: report?.report ?? null,
    agentLoopHistory: report?.agentLoopHistory ?? [],
    history,
    isLoading,
    error,
    activate,
    refresh,
    addTab,
    addTabFromMessage,
    selectTab,
    openConversation,
    closeTab,
  }
}
