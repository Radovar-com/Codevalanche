/**
 * Owns the per-conversation chat state multiplexer for Codevalanche Studio chat:
 * the saved StudioChatState map keyed by workspace:conversation, the active
 * conversation key ref, the workspace/conversation switch effect that saves
 * and restores slices, and the conversation-scoped dispatch/get used by run
 * lifecycles to update non-active conversations.
 *
 * Pure slice building/hydration lives in studioConversationChatState.
 */

import { useEffect, useRef } from "react"
import type { Dispatch } from "react"

import {
  createEmptyConversationChatState,
  hydrateConversationChatState,
  revokeConversationChatAttachmentUrls,
  revokeSavedConversationChatAttachmentUrls,
} from "./studioConversationChatState.ts"
import {
  createInitialStudioChatPlanState,
  studioReducer,
  type StudioAction,
  type StudioChatState,
  type StudioState,
} from "../../_state/studioReducer.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

export function resolveStudioConversationChatAction(input: {
  activeConversationKey: string
  conversationKey: string
  currentChat: StudioChatState
  savedConversationChatStates: ReadonlyMap<string, StudioChatState>
  studioState: StudioState
  action: StudioAction
}): { type: "dispatch-active"; action: StudioAction; chat: StudioChatState } | { type: "store-inactive"; chat: StudioChatState } {
  if (input.activeConversationKey === input.conversationKey) {
    const nextChat = studioReducer(
      {
        ...input.studioState,
        chat: input.currentChat,
      },
      input.action,
    ).chat
    return { type: "dispatch-active", action: input.action, chat: nextChat }
  }

  const previousChat = input.savedConversationChatStates.get(input.conversationKey)
    ?? createEmptyConversationChatState(input.currentChat)
  const nextChat = studioReducer(
    {
      ...input.studioState,
      chat: previousChat,
    },
    input.action,
  ).chat
  return { type: "store-inactive", chat: nextChat }
}

export function resolveConversationSwitchChatState(input: {
  baseChat: StudioChatState
  conversationId: string
  nextModelAuthorityEpoch?: string
  previousModelAuthorityEpoch?: string
  savedChat: StudioChatState | undefined
  workspaceId: string
}) {
  const hasExplicitAuthorityEpoch = typeof input.previousModelAuthorityEpoch === "string" ||
    typeof input.nextModelAuthorityEpoch === "string"
  const canReuseModelAuthority = !hasExplicitAuthorityEpoch ||
    input.previousModelAuthorityEpoch === input.nextModelAuthorityEpoch
  const inFlightCurrentChatBelongsToNextConversation =
    input.baseChat.isRunningAgent &&
    input.baseChat.pendingPrompt?.conversationId === input.conversationId
  const sourceChat = canReuseModelAuthority && input.savedChat ? input.savedChat :
    (inFlightCurrentChatBelongsToNextConversation
      ? input.baseChat
      : createEmptyConversationChatState(input.baseChat, {
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
      }, {
        reuseValidatedModelAuthority: canReuseModelAuthority,
      }))
  const nextChat = canReuseModelAuthority
    ? hydrateConversationChatState(sourceChat, input.baseChat)
    : sourceChat
  // PICKER-24n 0004 (25 Nov 2026, drum-18): an open model menu survives a
  // conversation switch. Right after New task the shell's selected conversation
  // settles a moment after the URL (the trace named "replace-conversation" in
  // every failing round), and that late switch shut the menu the person had just
  // opened. A person who switches conversations themselves presses outside the
  // menu first, which closes it before the switch, so this only keeps a menu
  // that nobody asked to close.
  if (!input.baseChat.chatModelPickerOpen || nextChat.chatModelPickerOpen) return nextChat
  return {
    ...nextChat,
    chatModelPickerOpen: true,
    chatModelPickerView: input.baseChat.chatModelPickerView,
    chatModelPickerAnchor: input.baseChat.chatModelPickerAnchor,
  }
}

export function isStudioConversationChatAuthorityCurrent(input: {
  activeConversationKey: string
  boundConversationKey: string
  activeModelAuthorityIdentity: string
  boundModelAuthorityIdentity: string
  activeModelAuthorityEpoch: string
  boundModelAuthorityEpoch: string
}) {
  return input.activeConversationKey === input.boundConversationKey &&
    input.activeModelAuthorityIdentity === input.boundModelAuthorityIdentity &&
    input.activeModelAuthorityEpoch === input.boundModelAuthorityEpoch
}

export function canRunStudioConversationChatImperativeAction(input: {
  activeConversationKey: string
  boundConversationKey: string
  activeModelAuthorityIdentity: string
  boundModelAuthorityIdentity: string
  activeModelAuthorityEpoch: string
  boundModelAuthorityEpoch: string
  latestModelAuthorityIdentity: string
}) {
  return input.latestModelAuthorityIdentity === input.activeModelAuthorityIdentity &&
    isStudioConversationChatAuthorityCurrent(input)
}

export type StudioConversationChatAuthorityTicket = {
  workspaceId: string
  conversationKey: string
  modelAuthorityIdentity: string
  modelAuthorityEpoch: string
  draftMaterializationTargetConversationKey?: string
  draftMaterializationSourceConversationKey?: string
  draftMaterializationAuthorityState?: "awaiting" | "retargeted" | "settled" | "retired"
  /** The person opened another New task: this send finishes in its own conversation, wherever they are. */
  draftMaterializationDetached?: boolean
}

export function captureStudioConversationChatAuthorityTicket(
  surface: StudioConversationChatAuthorityTicket,
): StudioConversationChatAuthorityTicket {
  return { ...surface }
}

export function isStudioConversationChatAuthorityTicketCurrent(input: {
  ticket: StudioConversationChatAuthorityTicket
  currentAuthority: StudioConversationChatAuthorityTicket
}) {
  return input.ticket.workspaceId === input.currentAuthority.workspaceId &&
    input.ticket.conversationKey === input.currentAuthority.conversationKey &&
    input.ticket.modelAuthorityIdentity === input.currentAuthority.modelAuthorityIdentity &&
    input.ticket.modelAuthorityEpoch === input.currentAuthority.modelAuthorityEpoch
}

/** A submitted run and its queued turns keep their original conversation. */
export function isStudioConversationChatContinuationAuthorityCurrent(input: {
  ticket: StudioConversationChatAuthorityTicket
  currentAuthority: StudioConversationChatAuthorityTicket
}) {
  return input.ticket.workspaceId === input.currentAuthority.workspaceId &&
    input.ticket.modelAuthorityIdentity === input.currentAuthority.modelAuthorityIdentity &&
    input.ticket.modelAuthorityEpoch === input.currentAuthority.modelAuthorityEpoch
}

export function beginStudioConversationChatDraftAuthorityHandoff(input: {
  ticket: StudioConversationChatAuthorityTicket
  currentAuthority: StudioConversationChatAuthorityTicket
}): boolean {
  const draftSuffix = `:${DRAFT_WORKSPACE_CONVERSATION_ID}`
  if (
    !isStudioConversationChatAuthorityTicketCurrent(input) ||
    !input.ticket.conversationKey.endsWith(draftSuffix)
  ) return false
  input.ticket.draftMaterializationSourceConversationKey = input.ticket.conversationKey
  input.ticket.draftMaterializationTargetConversationKey = undefined
  input.ticket.draftMaterializationAuthorityState = "awaiting"
  return true
}

export function retargetStudioConversationChatDraftAuthority(input: {
  ticket: StudioConversationChatAuthorityTicket
  authorityRef: { current: StudioConversationChatAuthorityTicket }
  materializedWorkspaceId: string
  materializedConversationKey: string
}): boolean {
  if (
    input.ticket.draftMaterializationAuthorityState !== "awaiting" ||
    !isStudioConversationChatDraftAuthorityHandoffCurrent({
      ticket: input.ticket,
      currentAuthority: input.authorityRef.current,
    }) ||
    input.ticket.workspaceId !== input.materializedWorkspaceId ||
    input.authorityRef.current.workspaceId !== input.materializedWorkspaceId ||
    input.materializedConversationKey === input.ticket.conversationKey
  ) return false

  input.ticket.conversationKey = input.materializedConversationKey
  input.ticket.draftMaterializationTargetConversationKey = input.materializedConversationKey
  input.ticket.draftMaterializationAuthorityState = "retargeted"
  return true
}

export function isStudioConversationChatDraftAuthorityHandoffCurrent(input: {
  ticket: StudioConversationChatAuthorityTicket
  currentAuthority: StudioConversationChatAuthorityTicket
}): boolean {
  const state = input.ticket.draftMaterializationAuthorityState
  const sourceConversationKey = input.ticket.draftMaterializationSourceConversationKey
  if (
    !state ||
    state === "retired" ||
    !sourceConversationKey ||
    input.ticket.workspaceId !== input.currentAuthority.workspaceId ||
    input.ticket.modelAuthorityIdentity !== input.currentAuthority.modelAuthorityIdentity ||
    input.ticket.modelAuthorityEpoch !== input.currentAuthority.modelAuthorityEpoch
  ) {
    if (state) input.ticket.draftMaterializationAuthorityState = "retired"
    return false
  }
  if (input.ticket.draftMaterializationDetached) return true
  if (state === "awaiting" && input.currentAuthority.conversationKey === sourceConversationKey) {
    return true
  }
  const targetConversationKey = input.ticket.draftMaterializationTargetConversationKey
  if (state === "retargeted" && input.currentAuthority.conversationKey === sourceConversationKey) return true
  if (
    (state === "retargeted" || state === "settled") &&
    targetConversationKey &&
    input.currentAuthority.conversationKey === targetConversationKey
  ) {
    input.ticket.draftMaterializationAuthorityState = "settled"
    return true
  }
  input.ticket.draftMaterializationAuthorityState = "retired"
  return false
}

export function isStudioConversationChatDraftAuthorityRetired(
  ticket: StudioConversationChatAuthorityTicket,
) {
  return ticket.draftMaterializationAuthorityState === "retired"
}

export function replaceStudioConversationChatAuthoritySurface(input: {
  authorityRef: { current: StudioConversationChatAuthorityTicket }
  nextAuthority: StudioConversationChatAuthorityTicket
  onReplaced?: () => void
}) {
  input.authorityRef.current = captureStudioConversationChatAuthorityTicket(input.nextAuthority)
  input.onReplaced?.()
}

export function runStudioConversationChatAuthorityStart<T>(input: {
  ticket: StudioConversationChatAuthorityTicket
  readCurrentAuthority: () => StudioConversationChatAuthorityTicket
  start: () => T
}): boolean {
  if (!isStudioConversationChatAuthorityTicketCurrent({
    ticket: input.ticket,
    currentAuthority: input.readCurrentAuthority(),
  })) return false
  input.start()
  return true
}

export function runStudioConversationChatDraftAuthorityStart<T>(input: {
  ticket: StudioConversationChatAuthorityTicket
  readCurrentAuthority: () => StudioConversationChatAuthorityTicket
  start: () => T
}): boolean {
  const currentAuthority = input.readCurrentAuthority()
  if (isStudioConversationChatDraftAuthorityRetired(input.ticket)) return false
  const handoffCurrent = isStudioConversationChatDraftAuthorityHandoffCurrent({
    ticket: input.ticket,
    currentAuthority,
  })
  if (isStudioConversationChatDraftAuthorityRetired(input.ticket)) return false
  if (
    !handoffCurrent &&
    !isStudioConversationChatAuthorityTicketCurrent({ ticket: input.ticket, currentAuthority })
  ) return false
  input.start()
  return true
}

export function resolveStudioConversationChatRenderBoundary(input: {
  activeConversationKey: string
  boundConversationKey: string
  activeModelAuthorityIdentity: string
  boundModelAuthorityIdentity: string
  activeModelAuthorityEpoch: string
  boundModelAuthorityEpoch: string
  conversationId: string
  workspaceId: string
  reducerChat: StudioChatState
}): { isCurrent: boolean; chat: StudioChatState } {
  const isCurrent = isStudioConversationChatAuthorityCurrent(input)
  if (isCurrent) return { isCurrent, chat: input.reducerChat }

  if (input.activeModelAuthorityIdentity !== input.boundModelAuthorityIdentity) {
    return {
      isCurrent,
      chat: createEmptyConversationChatState(input.reducerChat, {
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
      }, {
        reuseValidatedModelAuthority: false,
      }),
    }
  }

  if (input.activeConversationKey !== input.boundConversationKey) {
    return {
      isCurrent,
      chat: createEmptyConversationChatState(input.reducerChat, {
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
      }, {
        reuseValidatedModelAuthority:
          input.activeModelAuthorityEpoch === input.boundModelAuthorityEpoch,
      }),
    }
  }

  return {
    isCurrent,
    chat: resolveConversationModelAuthorityTransition({
      currentChat: input.reducerChat,
      conversationId: input.conversationId,
      workspaceId: input.workspaceId,
      previousModelAuthorityIdentity: input.boundModelAuthorityIdentity,
      nextModelAuthorityIdentity: input.activeModelAuthorityIdentity,
      previousModelAuthorityEpoch: input.boundModelAuthorityEpoch,
      nextModelAuthorityEpoch: input.activeModelAuthorityEpoch,
    }).chat,
  }
}

export function resolveConversationModelAuthorityTransition(input: {
  currentChat: StudioChatState
  conversationId: string
  workspaceId: string
  previousModelAuthorityIdentity: string
  nextModelAuthorityIdentity: string
  previousModelAuthorityEpoch: string
  nextModelAuthorityEpoch: string
}): {
  kind: "unchanged" | "epoch-changed" | "identity-changed"
  chat: StudioChatState
} {
  if (input.previousModelAuthorityIdentity !== input.nextModelAuthorityIdentity) {
    return {
      kind: "identity-changed",
      chat: createEmptyConversationChatState(input.currentChat, {
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
      }, {
        reuseValidatedModelAuthority: false,
      }),
    }
  }
  if (input.previousModelAuthorityEpoch !== input.nextModelAuthorityEpoch) {
    const { selectedChatRunChoice: _oldDefault, selectedChatModelChoice: _oldExact, ...presentation } = input.currentChat
    return {
      kind: "epoch-changed",
      chat: {
        ...presentation,
        isRunningAgent: false,
        runningStatusIndex: 0,
        runningStatusLabel: "",
        runningElapsedMs: 0,
        runningStartedAtMs: null,
        pendingPrompt: null,
        plan: createInitialStudioChatPlanState(),
        chatModelOptions: [],
        chatModelsStatus: "loading",
        chatModelsFallbackReason: null,
        // The epoch moved, so the evidence that described the previous one goes
        // with the list it described — a per-provider state or a connection
        // verdict from a retired authority is exactly the stale answer the
        // retirement exists to remove.
        chatModelConnections: [],
        chatProviderCatalogs: [],
        chatConfiguredConnectionInventory: null,
        selectedChatModelId: "",
        // An open model menu stays open (24 Nov 2026): its list empties and
        // refills from the new epoch, so no row of the old one can be picked.
        // A settings write or a CLI update anywhere moves the epoch at any
        // moment, and closing here shut the menu under the person's pointer
        // right after New task (drum-18). The account/workspace change above
        // still closes it.
      },
    }
  }
  return { kind: "unchanged", chat: input.currentChat }
}

export function shouldRetractStudioConversationExternalRunState(input: {
  reason: "workspace" | "conversation" | "authority"
  previousChat: Pick<StudioChatState, "isRunningAgent">
  nextChat: Pick<StudioChatState, "isRunningAgent">
}) {
  return input.reason === "authority" &&
    input.previousChat.isRunningAgent &&
    !input.nextChat.isRunningAgent
}

export function useStudioConversationChatStates(input: {
  studioState: StudioState
  chat: StudioChatState
  dispatch: Dispatch<StudioAction>
  workspaceId: string
  conversationId: string
  activeConversationKey: string
  modelAuthorityIdentity: string
  modelAuthorityEpoch: string
  /**
   * Called with the freshly hydrated slice right before it replaces the
   * reducer state, after the scoped imperative read has been rebound.
   */
  onActiveConversationReplaced: (
    nextChat: StudioChatState,
    reason: "workspace" | "conversation" | "authority",
    previousChat: StudioChatState,
  ) => void
  setError: (message: string | null) => void
}) {
  const activeWorkspaceIdRef = useRef(input.workspaceId)
  const activeConversationKeyRef = useRef(input.activeConversationKey)
  const activeModelAuthorityIdentityRef = useRef(input.modelAuthorityIdentity)
  const activeModelAuthorityEpochRef = useRef(input.modelAuthorityEpoch)
  const studioStateRef = useRef(input.studioState)
  const currentChatStateRef = useRef(input.chat)
  const conversationChatStatesRef = useRef<Map<string, StudioChatState>>(new Map())
  const pendingBodyAppendRef = useRef<{
    conversationKey: string
    entryId: string
    text: string
    frameId: number | null
  } | null>(null)

  function cancelPendingBodyAppendFrame() {
    const pending = pendingBodyAppendRef.current
    if (pending && pending.frameId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pending.frameId)
      pending.frameId = null
    }
  }

  const MAX_CACHED_INACTIVE_CHAT_STATES = 8
  const saveConversationChatState = (key: string, chat: StudioChatState) => {
    const map = conversationChatStatesRef.current
    // Refresh insertion order for LRU eviction.
    map.delete(key)
    map.set(key, chat)
    if (map.size <= MAX_CACHED_INACTIVE_CHAT_STATES + 1) return
    const activeKey = activeConversationKeyRef.current
    for (const [candidateKey, candidate] of map.entries()) {
      if (map.size <= MAX_CACHED_INACTIVE_CHAT_STATES + 1) break
      if (candidateKey === activeKey || candidateKey === key) continue
      if (candidate.isRunningAgent || candidate.pendingPrompt || candidate.queuedPrompts.length > 0) continue
      revokeConversationChatAttachmentUrls(candidate)
      map.delete(candidateKey)
    }
  }

  useEffect(() => {
    studioStateRef.current = input.studioState
    const pending = pendingBodyAppendRef.current
    const syncedChat = pending && pending.conversationKey === activeConversationKeyRef.current && pending.text.length > 0
      ? studioReducer(
        { ...input.studioState, chat: input.chat },
        { type: "chat/appendLocalEntryBody", entryId: pending.entryId, text: pending.text },
      ).chat
      : input.chat
    currentChatStateRef.current = syncedChat
    saveConversationChatState(activeConversationKeyRef.current, syncedChat)
  }, [input.chat, input.studioState])

  useEffect(() => {
    const previousWorkspaceId = activeWorkspaceIdRef.current
    const previousConversationKey = activeConversationKeyRef.current
    const previousModelAuthorityIdentity = activeModelAuthorityIdentityRef.current
    const previousModelAuthorityEpoch = activeModelAuthorityEpochRef.current
    const currentChat = currentChatStateRef.current
    const replaceChat = (chat: StudioChatState, reason: "workspace" | "conversation" | "authority") => {
      cancelPendingBodyAppendFrame()
      pendingBodyAppendRef.current = null
      currentChatStateRef.current = chat
      saveConversationChatState(input.activeConversationKey, chat)
      input.onActiveConversationReplaced(chat, reason, currentChat)
      input.dispatch({ type: "chat/replaceState", chat })
      input.setError(null)
    }

    if (previousWorkspaceId !== input.workspaceId) {
      conversationChatStatesRef.current.set(previousConversationKey, currentChat)
      revokeSavedConversationChatAttachmentUrls(conversationChatStatesRef.current)
      conversationChatStatesRef.current.clear()
      activeWorkspaceIdRef.current = input.workspaceId
      activeConversationKeyRef.current = input.activeConversationKey
      activeModelAuthorityIdentityRef.current = input.modelAuthorityIdentity
      activeModelAuthorityEpochRef.current = input.modelAuthorityEpoch
      const nextChat = createEmptyConversationChatState(currentChat, {
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
      }, {
        reuseValidatedModelAuthority: false,
      })
      replaceChat(nextChat, "workspace")
      return
    }

    // A profile change also retires inactive threads when navigation lands in the same commit.
    if (previousConversationKey === input.activeConversationKey || previousModelAuthorityIdentity !== input.modelAuthorityIdentity) {
      const transition = resolveConversationModelAuthorityTransition({
        currentChat,
        conversationId: input.conversationId,
        workspaceId: input.workspaceId,
        previousModelAuthorityIdentity,
        nextModelAuthorityIdentity: input.modelAuthorityIdentity,
        previousModelAuthorityEpoch,
        nextModelAuthorityEpoch: input.modelAuthorityEpoch,
      })
      if (transition.kind === "unchanged") return
      if (transition.kind === "identity-changed") {
        activeConversationKeyRef.current = input.activeConversationKey
        revokeConversationChatAttachmentUrls(currentChat)
        conversationChatStatesRef.current.delete(previousConversationKey)
        revokeSavedConversationChatAttachmentUrls(conversationChatStatesRef.current)
        conversationChatStatesRef.current.clear()
      }
      activeModelAuthorityIdentityRef.current = input.modelAuthorityIdentity
      activeModelAuthorityEpochRef.current = input.modelAuthorityEpoch
      replaceChat(transition.chat, "authority")
      return
    }

    saveConversationChatState(previousConversationKey, currentChat)
    activeConversationKeyRef.current = input.activeConversationKey
    activeModelAuthorityIdentityRef.current = input.modelAuthorityIdentity
    activeModelAuthorityEpochRef.current = input.modelAuthorityEpoch
    const savedChat = conversationChatStatesRef.current.get(input.activeConversationKey)
    const nextChat = resolveConversationSwitchChatState({
      baseChat: currentChat,
      conversationId: input.conversationId,
      nextModelAuthorityEpoch: input.modelAuthorityEpoch,
      previousModelAuthorityEpoch,
      savedChat,
      workspaceId: input.workspaceId,
    })
    replaceChat(nextChat, "conversation")
  }, [input.activeConversationKey, input.conversationId, input.modelAuthorityEpoch, input.modelAuthorityIdentity, input.onActiveConversationReplaced, input.workspaceId, input.setError])

  function getConversationChatState(conversationKey: string) {
    if (activeConversationKeyRef.current === conversationKey) {
      return currentChatStateRef.current
    }
    return conversationChatStatesRef.current.get(conversationKey)
      ?? createEmptyConversationChatState(currentChatStateRef.current)
  }

  function flushPendingBodyAppend() {
    const pending = pendingBodyAppendRef.current
    if (!pending) return
    cancelPendingBodyAppendFrame()
    pendingBodyAppendRef.current = null
    if (pending.conversationKey === activeConversationKeyRef.current && pending.text.length > 0) {
      input.dispatch({
        type: "chat/appendLocalEntryBody",
        entryId: pending.entryId,
        text: pending.text,
      })
    }
  }

  useEffect(() => {
    return () => {
      cancelPendingBodyAppendFrame()
      pendingBodyAppendRef.current = null
    }
  }, [])

  function dispatchChatActionForConversation(conversationKey: string, action: StudioAction) {
    const result = resolveStudioConversationChatAction({
      activeConversationKey: activeConversationKeyRef.current,
      conversationKey,
      currentChat: currentChatStateRef.current,
      savedConversationChatStates: conversationChatStatesRef.current,
      studioState: studioStateRef.current,
      action,
    })
    if (result.type === "dispatch-active") {
      // Run lifecycles can dispatch several events before React commits an
      // effect. Keep the imperative read model current so a streamed delta
      // sees the optimistic assistant entry created immediately before it.
      currentChatStateRef.current = result.chat
      saveConversationChatState(conversationKey, result.chat)
      // Coalesce high-frequency streamed text deltas to at most one React dispatch
      // per animation frame (60 Hz) so concurrent streams never starve typing (ADEMark A8).
      if (action.type === "chat/appendLocalEntryBody" && typeof requestAnimationFrame === "function") {
        const pending = pendingBodyAppendRef.current
        if (pending && pending.conversationKey === conversationKey && pending.entryId === action.entryId) {
          pending.text += action.text
          return
        }
        flushPendingBodyAppend()
        const entry = {
          conversationKey,
          entryId: action.entryId,
          text: action.text,
          frameId: null as number | null,
        }
        pendingBodyAppendRef.current = entry
        entry.frameId = requestAnimationFrame(() => {
          if (pendingBodyAppendRef.current === entry) {
            entry.frameId = null
            flushPendingBodyAppend()
          }
        })
        return
      }
      flushPendingBodyAppend()
      input.dispatch(action)
      return
    }

    saveConversationChatState(conversationKey, result.chat)
  }

  return {
    activeConversationKeyRef,
    activeModelAuthorityIdentityRef,
    activeModelAuthorityEpochRef,
    getConversationChatState,
    dispatchChatActionForConversation,
    readQueuedPrompts: () => getConversationChatState(input.activeConversationKey).queuedPrompts,
    replaceQueuedPrompts: (prompts: StudioChatState["queuedPrompts"]) =>
      dispatchChatActionForConversation(input.activeConversationKey, { type: "chat/setQueuedPrompts", prompts }),
  }
}
