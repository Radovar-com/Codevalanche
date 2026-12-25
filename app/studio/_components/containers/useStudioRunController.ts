"use client"

import { useCallback, useEffect, useMemo, useRef } from "react"

import {
  CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE,
  abortStudioRunContextIfStale,
  isStudioRunContextCurrent,
  throwIfStudioRunContextStale,
  type StudioRunContextIdentity,
} from "./studioRunContextGuard.ts"
import {
  canRunStudioConversationChatImperativeAction,
  captureStudioConversationChatAuthorityTicket,
  isStudioConversationChatAuthorityTicketCurrent,
  isStudioConversationChatContinuationAuthorityCurrent,
  isStudioConversationChatDraftAuthorityHandoffCurrent,
  isStudioConversationChatDraftAuthorityRetired,
  replaceStudioConversationChatAuthoritySurface,
  runStudioConversationChatDraftAuthorityStart,
  type StudioConversationChatAuthorityTicket,
} from "./useStudioConversationChatStates.ts"
import {
  createCodevalancheStudioMessage,
  type CodevalancheStudioDisplayMessage,
} from "../../../../lib/localization/codevalancheStudioLocalization.ts"

export type StudioAgentRunContext = StudioRunContextIdentity & {
  presentationConversationKey?: string | null
  /** New task was opened again while this run was starting: its screen is no longer this run's. */
  presentationReleased?: boolean
  preservedDraftConversationId?: string
  selectedPath: string | null
  projectContext: { projectId: string; specId: string | null } | null | undefined
}

export type StudioActiveRunKind = "native_full" | "exclusive" | "read_only_workspace"

type StudioActiveRunRegistration = {
  kind: StudioActiveRunKind
  controller?: AbortController | null
  serverRunId?: string | null
}

type StudioActiveRunCandidate = {
  conversationKey: string
  kind: StudioActiveRunKind
}

export type StudioActiveRunRegistry = {
  hasAny: () => boolean
  isActive: (conversationKey: string, controller?: AbortController | null) => boolean
  hasBlocking: (candidate: StudioActiveRunCandidate) => boolean
  getController: (conversationKey: string) => AbortController | null
  getServerRunId: (conversationKey: string) => string | null
  isAwaitingServerRun: (conversationKey: string) => boolean
  setServerRunId: (conversationKey: string, runId: string) => boolean
  abort: (conversationKey: string, reason?: unknown) => boolean
  register: (
    runContext: StudioRunContextIdentity,
    registration: StudioActiveRunRegistration,
  ) => boolean
  unregister: (
    runContext: StudioRunContextIdentity,
    controller?: AbortController | null,
  ) => boolean
  /** `keeps` names the conversations whose run must stay until its Stop has reached it. */
  abortAll: (reason?: unknown, keeps?: (conversationKey: string) => boolean) => void
}

/**
 * Run ownership and rendered-conversation identity are intentionally different.
 * A run remains owned while it finishes in the background after the user switches
 * conversations, but only the rendered conversation may present global UI state.
 */
export function isStudioRunContextOwned(input: {
  runContext: StudioRunContextIdentity
  currentContext: StudioRunContextIdentity
  activeRunRegistry: Pick<StudioActiveRunRegistry, "isActive">
}): boolean {
  return input.activeRunRegistry.isActive(input.runContext.conversationKey) ||
    isStudioRunContextCurrent(input.runContext, input.currentContext)
}

export function isStudioRunContextRendered(input: {
  runContext: StudioRunContextIdentity
  renderedContext: StudioRunContextIdentity
}): boolean {
  return isStudioRunContextCurrent(input.runContext, input.renderedContext)
}

function hasBlockingStudioActiveRun(input: {
  activeRuns: Iterable<readonly [string, StudioActiveRunKind]>
  candidate: StudioActiveRunCandidate
}): boolean {
  for (const [conversationKey] of input.activeRuns) {
    if (conversationKey === input.candidate.conversationKey) return true
  }
  return false
}

export function createStudioActiveRunRegistry(): StudioActiveRunRegistry {
  const records = new Map<string, {
    kind: StudioActiveRunKind
    controller: AbortController | null
    serverRunId: string | null
  }>()

  const registry: StudioActiveRunRegistry = {
    hasAny() {
      return records.size > 0
    },
    isActive(conversationKey, controller) {
      const record = records.get(conversationKey)
      if (!record) return false
      return !controller || record.controller === controller
    },
    hasBlocking(candidate) {
      return hasBlockingStudioActiveRun({
        activeRuns: Array.from(records, ([conversationKey, record]) => [conversationKey, record.kind] as const),
        candidate,
      })
    },
    getController(conversationKey) {
      return records.get(conversationKey)?.controller || null
    },
    getServerRunId(conversationKey) {
      return records.get(conversationKey)?.serverRunId || null
    },
    isAwaitingServerRun(conversationKey) {
      return records.get(conversationKey)?.serverRunId === null
    },
    setServerRunId(conversationKey, runId) {
      const record = records.get(conversationKey)
      const safeRunId = runId.trim()
      if (!record || !safeRunId) return false
      record.serverRunId = safeRunId
      return true
    },
    abort(conversationKey, reason) {
      const controller = records.get(conversationKey)?.controller
      if (!controller) return false
      controller.abort(reason)
      return true
    },
    register(runContext, registration) {
      const candidate = {
        conversationKey: runContext.conversationKey,
        kind: registration.kind,
      }
      if (registry.hasBlocking(candidate)) return false
      records.set(runContext.conversationKey, {
        kind: registration.kind,
        controller: registration.controller || null,
        serverRunId: registration.serverRunId?.trim() || null,
      })
      return true
    },
    unregister(runContext, controller) {
      const record = records.get(runContext.conversationKey)
      if (!record) return false
      if (controller && record.controller !== controller) return false
      records.delete(runContext.conversationKey)
      return true
    },
    abortAll(reason, keeps) {
      for (const [conversationKey, record] of records) {
        if (keeps?.(conversationKey)) continue
        record.controller?.abort(reason)
        records.delete(conversationKey)
      }
    },
  }
  return registry
}

/**
 * THE RUN'S AUTHORITY, ONCE.
 *
 * Ownership (above) answers "whose run is this"; the fence answers "may this
 * account, in this workspace, under this model list, act at all" — and both now
 * come from the one controller instead of being recomputed panel by panel. The
 * container used to mint the ticket in five places from the same four fields,
 * guarding three of them and not the other two, with eight decision closures
 * reading two refs it also owned. The state lives in the hook below; this
 * factory is the whole decision surface and stays testable without a DOM.
 */
export type StudioRunAuthorityFence = {
  /** The raw ticket for the surface as rendered. Unguarded, like the captures in effects. */
  captureModelAuthorityTicket: () => StudioConversationChatAuthorityTicket
  hasCurrentModelAuthority: () => boolean
  /** Raises the shipped refusal and reports whether the action must stop. */
  rejectStaleModelAuthorityAction: () => boolean
  /** The guarded capture: refuses and returns null instead of handing out a stale ticket. */
  captureCurrentModelAuthorityTicket: () => StudioConversationChatAuthorityTicket | null
  isModelAuthorityTicketCurrent: (ticket: StudioConversationChatAuthorityTicket) => boolean
  isRunModelAuthorityCurrent: (
    ticket: StudioConversationChatAuthorityTicket,
    runContext: Pick<StudioRunContextIdentity, "conversationKey">,
  ) => boolean
  runWithCurrentModelAuthority: <T>(
    ticket: StudioConversationChatAuthorityTicket,
    start: () => T,
  ) => { started: boolean; value: T | undefined }
  abortStaleModelAuthorityContinuations: () => void
  beginModelAuthorityContinuation: (
    ticket: StudioConversationChatAuthorityTicket,
    isCurrent?: () => boolean,
  ) => { controller: AbortController; finish: () => void } | null
}

const STUDIO_RUN_AUTHORITY_STALE_REFUSAL = createCodevalancheStudioMessage(
  "studio.core.yourAccountOrModelSettingsChangedWaitForTheCurrentModelListBeforeSubmitting",
)

export function createStudioRunAuthorityFence(input: {
  workspaceId: string
  activeConversationKey: string
  modelAuthorityIdentity: string
  modelAuthorityEpoch: string
  /** The render boundary: a superseded chat slice may not act imperatively. */
  isActiveConversationChatStateCurrent: boolean
  readBoundConversationKey: () => string
  readBoundModelAuthorityIdentity: () => string
  readBoundModelAuthorityEpoch: () => string
  readLatestModelAuthorityIdentity: () => string
  readCurrentAuthority: () => StudioConversationChatAuthorityTicket
  continuationControllers: Map<AbortController, () => boolean>
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
}): StudioRunAuthorityFence {
  function captureModelAuthorityTicket() {
    return captureStudioConversationChatAuthorityTicket({
      workspaceId: input.workspaceId,
      conversationKey: input.activeConversationKey,
      modelAuthorityIdentity: input.modelAuthorityIdentity,
      modelAuthorityEpoch: input.modelAuthorityEpoch,
    })
  }
  function hasCurrentModelAuthority() {
    return input.isActiveConversationChatStateCurrent && canRunStudioConversationChatImperativeAction({
      activeConversationKey: input.activeConversationKey,
      boundConversationKey: input.readBoundConversationKey(),
      activeModelAuthorityIdentity: input.modelAuthorityIdentity,
      boundModelAuthorityIdentity: input.readBoundModelAuthorityIdentity(),
      activeModelAuthorityEpoch: input.modelAuthorityEpoch,
      boundModelAuthorityEpoch: input.readBoundModelAuthorityEpoch(),
      latestModelAuthorityIdentity: input.readLatestModelAuthorityIdentity(),
    })
  }
  function rejectStaleModelAuthorityAction() {
    if (hasCurrentModelAuthority()) return false
    input.setError(STUDIO_RUN_AUTHORITY_STALE_REFUSAL)
    return true
  }
  function isModelAuthorityTicketCurrent(ticket: StudioConversationChatAuthorityTicket) {
    if (isStudioConversationChatDraftAuthorityRetired(ticket)) return false
    const currentAuthority = input.readCurrentAuthority()
    const handoffCurrent = isStudioConversationChatDraftAuthorityHandoffCurrent({
      ticket,
      currentAuthority,
    })
    if (isStudioConversationChatDraftAuthorityRetired(ticket)) return false
    if (handoffCurrent) return true
    return isStudioConversationChatAuthorityTicketCurrent({ ticket, currentAuthority })
  }
  return {
    captureModelAuthorityTicket,
    hasCurrentModelAuthority,
    rejectStaleModelAuthorityAction,
    captureCurrentModelAuthorityTicket() {
      if (rejectStaleModelAuthorityAction()) return null
      return captureModelAuthorityTicket()
    },
    isModelAuthorityTicketCurrent,
    isRunModelAuthorityCurrent(ticket, runContext) {
      return ticket.conversationKey === runContext.conversationKey &&
        isStudioConversationChatContinuationAuthorityCurrent({
          ticket,
          currentAuthority: input.readCurrentAuthority(),
        })
    },
    runWithCurrentModelAuthority<T>(ticket: StudioConversationChatAuthorityTicket, start: () => T) {
      let value: T | undefined
      const started = runStudioConversationChatDraftAuthorityStart({
        ticket,
        readCurrentAuthority: input.readCurrentAuthority,
        start: () => { value = start() },
      })
      return { started, value }
    },
    abortStaleModelAuthorityContinuations() {
      for (const [controller, isCurrent] of input.continuationControllers) {
        if (isCurrent()) continue
        controller.abort()
        input.continuationControllers.delete(controller)
      }
    },
    beginModelAuthorityContinuation(ticket, isCurrent = () => isModelAuthorityTicketCurrent(ticket)) {
      if (!isCurrent()) return null
      const controller = new AbortController()
      input.continuationControllers.set(controller, isCurrent)
      return {
        controller,
        finish: () => { input.continuationControllers.delete(controller) },
      }
    },
  }
}

/**
 * The fence's state: the continuation registry and the live authority surface.
 *
 * It is a hook rather than part of `useStudioRunController` only because the
 * render boundary it needs (`isActiveConversationChatStateCurrent`) is resolved
 * after the per-conversation chat states are multiplexed. It is the same owner
 * — one module, one surface, one continuation registry — not a second one.
 */
export function useStudioRunAuthorityFence(input: {
  workspaceId: string
  activeConversationKey: string
  modelAuthorityIdentity: string
  modelAuthorityEpoch: string
  isActiveConversationChatStateCurrent: boolean
  boundConversationKeyRef: { current: string }
  boundModelAuthorityIdentityRef: { current: string }
  boundModelAuthorityEpochRef: { current: string }
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
}) {
  const continuationControllersRef = useRef(new Map<AbortController, () => boolean>())
  const latestModelAuthorityIdentityRef = useRef(input.modelAuthorityIdentity)
  latestModelAuthorityIdentityRef.current = input.modelAuthorityIdentity
  const latestModelAuthoritySurfaceRef = useRef<StudioConversationChatAuthorityTicket>({
    workspaceId: input.workspaceId,
    conversationKey: input.activeConversationKey,
    modelAuthorityIdentity: input.modelAuthorityIdentity,
    modelAuthorityEpoch: input.modelAuthorityEpoch,
  })
  const fence = createStudioRunAuthorityFence({
    workspaceId: input.workspaceId,
    activeConversationKey: input.activeConversationKey,
    modelAuthorityIdentity: input.modelAuthorityIdentity,
    modelAuthorityEpoch: input.modelAuthorityEpoch,
    isActiveConversationChatStateCurrent: input.isActiveConversationChatStateCurrent,
    readBoundConversationKey: () => input.boundConversationKeyRef.current,
    readBoundModelAuthorityIdentity: () => input.boundModelAuthorityIdentityRef.current,
    readBoundModelAuthorityEpoch: () => input.boundModelAuthorityEpochRef.current,
    readLatestModelAuthorityIdentity: () => latestModelAuthorityIdentityRef.current,
    readCurrentAuthority: () => latestModelAuthoritySurfaceRef.current,
    continuationControllers: continuationControllersRef.current,
    setError: input.setError,
  })
  replaceStudioConversationChatAuthoritySurface({
    authorityRef: latestModelAuthoritySurfaceRef,
    nextAuthority: {
      workspaceId: input.workspaceId,
      conversationKey: input.activeConversationKey,
      modelAuthorityIdentity: input.modelAuthorityIdentity,
      modelAuthorityEpoch: input.modelAuthorityEpoch,
    },
    onReplaced: () => fence.abortStaleModelAuthorityContinuations(),
  })
  return {
    ...fence,
    latestModelAuthorityIdentityRef,
    latestModelAuthoritySurfaceRef,
  }
}

export function useStudioRunController(input: {
  workspaceId: string
  conversationId: string
  conversationKey: string
  selectedPath: string | null
  projectContext: { projectId: string; specId: string | null } | null | undefined
  admissionCancelLatchRef?: { current: { hasPendingStopFor: (conversationKey: string) => boolean } }
}) {
  const { admissionCancelLatchRef } = input
  const currentStudioRunContext = useMemo(() => ({
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    conversationKey: input.conversationKey,
  }), [input.conversationId, input.conversationKey, input.workspaceId])
  const activeStudioRunRegistryRef = useRef<StudioActiveRunRegistry | null>(null)
  if (!activeStudioRunRegistryRef.current) {
    activeStudioRunRegistryRef.current = createStudioActiveRunRegistry()
  }
  const activeStudioRunRegistry = activeStudioRunRegistryRef.current
  const currentStudioRunContextRef = useRef(currentStudioRunContext)
  currentStudioRunContextRef.current = currentStudioRunContext
  const renderedStudioRunContextRef = useRef(currentStudioRunContext)
  renderedStudioRunContextRef.current = currentStudioRunContext

  useEffect(() => {
    return () => {
      // A run stopped before it had a number is let go only once its Stop knows which run that is.
      activeStudioRunRegistry.abortAll(CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE,
        (conversationKey) => admissionCancelLatchRef?.current.hasPendingStopFor(conversationKey) === true)
    }
  }, [activeStudioRunRegistry, admissionCancelLatchRef])

  const getActiveRunContext = useCallback(function getActiveRunContext(): StudioAgentRunContext {
    return {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      conversationKey: input.conversationKey,
      selectedPath: input.selectedPath,
      projectContext: input.projectContext,
    }
  }, [
    input.conversationId,
    input.conversationKey,
    input.projectContext,
    input.selectedPath,
    input.workspaceId,
  ])

  const isAgentRunContextOwned = useCallback(function isAgentRunContextOwned(
    runContext: StudioRunContextIdentity,
  ) {
    return isStudioRunContextOwned({
      runContext,
      currentContext: currentStudioRunContextRef.current,
      activeRunRegistry: activeStudioRunRegistry,
    })
  }, [activeStudioRunRegistry])

  // Compatibility name for run lifecycle code. This answers ownership, not visibility.
  const isAgentRunContextCurrent = useCallback(function isAgentRunContextCurrent(
    runContext: StudioRunContextIdentity,
  ) {
    return isAgentRunContextOwned(runContext)
  }, [isAgentRunContextOwned])

  const isAgentRunContextRendered = useCallback(function isAgentRunContextRendered(
    runContext: StudioRunContextIdentity,
  ) {
    return isStudioRunContextRendered({
      runContext,
      renderedContext: renderedStudioRunContextRef.current,
    })
  }, [])

  const adoptActiveRunContext = useCallback(function adoptActiveRunContext(
    runContext: StudioRunContextIdentity,
  ) {
    currentStudioRunContextRef.current = {
      workspaceId: runContext.workspaceId,
      conversationId: runContext.conversationId,
      conversationKey: runContext.conversationKey,
    }
  }, [])

  // A run keeps going when the user opens ANOTHER conversation of the same
  // project. Its stream updates are dispatched by conversation key, so they
  // land in the right thread whether or not it is on screen; the run used to
  // be aborted client-side on the switch, which showed "Stopped before
  // completion" and left the thread dead while the sidecar carried on
  // (owner, 2026-09-02). Leaving the PROJECT still aborts.
  const relaxedCurrentContext = (runContext: StudioRunContextIdentity) =>
    currentStudioRunContextRef.current.workspaceId === runContext.workspaceId
      ? runContext
      : currentStudioRunContextRef.current

  const abortAgentRunIfContextStale = useCallback(function abortAgentRunIfContextStale(
    runContext: StudioRunContextIdentity,
    controller: AbortController,
  ) {
    if (activeStudioRunRegistry.isActive(runContext.conversationKey, controller)) return false
    return abortStudioRunContextIfStale({
      runContext,
      currentContext: relaxedCurrentContext(runContext),
      controller,
    })
  }, [activeStudioRunRegistry])

  const throwIfAgentRunContextStale = useCallback(function throwIfAgentRunContextStale(
    runContext: StudioRunContextIdentity,
    controller: AbortController,
  ) {
    if (activeStudioRunRegistry.isActive(runContext.conversationKey, controller)) return
    throwIfStudioRunContextStale({
      runContext,
      currentContext: relaxedCurrentContext(runContext),
      controller,
    })
  }, [activeStudioRunRegistry])

  return useMemo(() => ({
    activeStudioRunRegistry,
    adoptActiveRunContext,
    getActiveRunContext,
    isAgentRunContextOwned,
    isAgentRunContextCurrent,
    isAgentRunContextRendered,
    abortAgentRunIfContextStale,
    throwIfAgentRunContextStale,
  }), [
    abortAgentRunIfContextStale,
    activeStudioRunRegistry,
    adoptActiveRunContext,
    getActiveRunContext,
    isAgentRunContextOwned,
    isAgentRunContextCurrent,
    isAgentRunContextRendered,
    throwIfAgentRunContextStale,
  ])
}
