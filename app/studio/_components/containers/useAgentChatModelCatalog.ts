"use client"

import { useCallback, useEffect, useRef } from "react"
import { canRequestCodevalancheStudioIdentityScopedRead } from "@/app/studio/_components/boot/codevalancheStudioComposerBootFocus.ts"
import {
  fetchCodevalancheDesktopRuntimeModelsForStudioPicker,
  mergeCodevalancheStudioChatModelsWithDesktopRuntimeModels,
} from "@/lib/desktop/codevalancheDesktopModelPickerUiBridge"
import { CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT } from "@/app/studio/settings/_components/codevalancheDesktopProviderRuntimeEvents"
import { fetchCodevalancheDesktopModels } from "@/lib/desktop/codevalancheDesktopModelPickerClient"
import { codevalancheRouteFetch, requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { buildCodevalancheDesktopSettingsProfileKey } from "@/lib/desktop/settings/codevalancheDesktopSettingsValidatedSnapshot"
import { useStudioChatOpeningModelsRead, useStudioChatPublishedModels } from "./useStudioChatPublishedModels.ts"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { subscribeToCodevalancheWake } from "@/lib/ui/codevalancheWakeSignal" // Lot C — C8
import { StudioModels } from "@/lib/generated/contracts/model-picker-display"
import { createStudioChatModelDiscovery, type StudioChatModelDiscoveryInput } from "./studioChatModelDiscovery.ts"
import { replaceStudioConversationChatAuthoritySurface } from "./useStudioConversationChatStates.ts"
import type { useStudioRunAuthorityFence } from "./useStudioRunController.ts"
import type { StudioChatState } from "@/app/studio/_state/studioReducer"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { codevalancheStudioModelsRequests } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

type AgentChatRunAuthorityFence = ReturnType<typeof useStudioRunAuthorityFence>

/**
 * The chat container's model catalog (R2, chat split A): the discovery that
 * owns the picker's list, the host's published models, and the reads taken when
 * the identity is admitted, a selection is restored, a run ends, a conversation
 * is entered, settings or a provider's runtime change, or the window wakes.
 * Moved out of AgentChatContainer.tsx unchanged; called exactly where the code
 * stood, so the order of hooks and effects is the same.
 */
export function useAgentChatModelCatalog({
  input,
  chat,
  dispatch,
  codevalancheFirstSurface,
  activeConversationKey,
  modelAuthorityIdentity,
  modelAuthorityEpoch,
  latestModelAuthoritySurfaceRef,
  modelAuthoritySettingsRevisionRef,
  setModelAuthoritySettingsRevision,
  abortStaleModelAuthorityContinuations,
}: {
  readonly input: Pick<AgentChatContainerProps, "composerDraftStorageSubject" | "selectedWorkspace">
  readonly chat: Pick<StudioChatState, "selectedChatModelId" | "selectedChatRunChoice" | "isRunningAgent" | "chatModelsReadOnlyPresentation" | "chatModelsStatus" | "chatModelOptions" | "chatConfiguredConnectionInventory">
  readonly dispatch: StudioChatModelDiscoveryInput["dispatch"]
  readonly codevalancheFirstSurface: { readonly identityAdmitted: boolean }
  readonly activeConversationKey: string
  readonly modelAuthorityIdentity: string
  readonly modelAuthorityEpoch: string
  readonly latestModelAuthoritySurfaceRef: AgentChatRunAuthorityFence["latestModelAuthoritySurfaceRef"]
  readonly modelAuthoritySettingsRevisionRef: { current: number }
  readonly setModelAuthoritySettingsRevision: (revision: number) => void
  readonly abortStaleModelAuthorityContinuations: AgentChatRunAuthorityFence["abortStaleModelAuthorityContinuations"]
}) {
  const selectedChatModelIdRef = useRef(chat.selectedChatModelId)
  selectedChatModelIdRef.current = chat.selectedChatModelId
  const modelDiscoveryRef = useRef<ReturnType<typeof createStudioChatModelDiscovery> | null>(null)
  if (!modelDiscoveryRef.current) {
    modelDiscoveryRef.current = createStudioChatModelDiscovery({
      dispatch,
      readSelectedModelId: () => selectedChatModelIdRef.current, // #34: the host must not park the sweep this model needs
      readDesktopMode: readCodevalancheDesktopModeFromGlobal,
      fetchDesktopModels: (options) => fetchCodevalancheDesktopModels(codevalancheRouteFetch, options),
      fetchCodevalancheModels: async () => {
        const response = await requestCodevalancheRoute(codevalancheStudioModelsRequests.GET().path, { cache: "no-store" })
        if (!response.ok) {
          throw new Error(`codevalanche_models_route_status_${response.status}`) // Lot G — G1 (UI-14 part 2): never shown; discovery keeps its fallback
        }
        return StudioModels.parse(await response.json())
      },
      fetchDesktopRuntimeModels: () => fetchCodevalancheDesktopRuntimeModelsForStudioPicker(codevalancheRouteFetch),
      mergeModelsWithDesktopRuntimeModels: mergeCodevalancheStudioChatModelsWithDesktopRuntimeModels,
    })
  }
  const modelDiscovery = modelDiscoveryRef.current
  useStudioChatPublishedModels({ enabled: codevalancheFirstSurface.identityAdmitted && readCodevalancheDesktopModeFromGlobal().enabled,
    profileKey: buildCodevalancheDesktopSettingsProfileKey(input.composerDraftStorageSubject),
    authorityKey: JSON.stringify([modelAuthorityIdentity, modelAuthorityEpoch, activeConversationKey]),
    isCurrent: () => latestModelAuthoritySurfaceRef.current.modelAuthorityIdentity === modelAuthorityIdentity
      && latestModelAuthoritySurfaceRef.current.modelAuthorityEpoch === modelAuthorityEpoch
      && latestModelAuthoritySurfaceRef.current.conversationKey === activeConversationKey,
    adopt: modelDiscovery.adoptPublishedDesktopModels })
  const loadCodevalancheChatModels = useCallback((options?: {
    readonly isCancelled?: () => boolean
    readonly fresh?: boolean
  }) => modelDiscovery.loadCodevalancheChatModels(options), [modelDiscovery])
  useStudioChatOpeningModelsRead({ enabled: codevalancheFirstSurface.identityAdmitted, chat, load: loadCodevalancheChatModels })
  // D7: the catalog is a read taken ON BEHALF OF the identity, and on a boot
  // with a stored account the session endpoint answers Guest several seconds
  // before the shell has re-established the real tenant. Fenced on the layout's
  // admission snapshot; outside a gated tree it is already admitted, so a panel
  // mounted alone is unchanged.
  useEffect(() => {
    if (!canRequestCodevalancheStudioIdentityScopedRead({
      identityAdmitted: codevalancheFirstSurface.identityAdmitted,
    })) return
    let cancelled = false
    modelDiscovery.invalidateModelAuthority()
    void loadCodevalancheChatModels({ isCancelled: () => cancelled })
    return () => {
      cancelled = true
    }
  }, [
    codevalancheFirstSurface.identityAdmitted,
    loadCodevalancheChatModels,
    modelAuthorityIdentity,
    modelDiscovery,
  ])
  // #34: a selection restored after the first read must not wait on the flat poll.
  useEffect(() => { void modelDiscovery.loadCodevalancheChatModelsForSelection() }, [chat.selectedChatModelId, modelDiscovery])
  // H90: RE-ASK WHEN A RUN ENDS, AND WHEN A CONVERSATION IS (RE)ENTERED.
  //
  // The container is keyed by workspace, not by conversation, so switching
  // conversation neither remounts nor re-reads the catalog; and nothing at all
  // was wired to a run finishing. On 2026-09-20 the owner pressed Stop, left
  // the conversation and came back, and the first read after that landed on a
  // degraded answer which the host then pinned and the renderer never asked
  // about again — the picker stayed empty for nine minutes with the local
  // engine resident and idle.
  //
  // Both are moments the machine has demonstrably just changed: a run ends with
  // an engine that has finished loading or unloading a model, and a conversation
  // entered after minutes away is the first time in minutes that anyone looks at
  // the list. Deliberately NOT `fresh`: this asks the host, it does not order it
  // to re-sweep, so a warm answer costs the milliseconds the route already
  // measures and a stale one is corrected behind.
  const previousAgentRunActiveRef = useRef(chat.isRunningAgent === true)
  useEffect(() => {
    const runActive = chat.isRunningAgent === true
    const runJustEnded = previousAgentRunActiveRef.current && !runActive
    previousAgentRunActiveRef.current = runActive
    if (runActive && !runJustEnded) return
    if (!canRequestCodevalancheStudioIdentityScopedRead({
      identityAdmitted: codevalancheFirstSurface.identityAdmitted,
    })) return
    if (!readCodevalancheDesktopModeFromGlobal().enabled) return
    let cancelled = false
    void loadCodevalancheChatModels({ isCancelled: () => cancelled })
    return () => {
      cancelled = true
    }
  }, [
    activeConversationKey,
    chat.isRunningAgent,
    codevalancheFirstSurface.identityAdmitted,
    loadCodevalancheChatModels,
  ])
  useEffect(() => {
    function reloadDesktopModels(event: Event) {
      if (event.type === "codevalanche-desktop-settings-changed") {
        const detail = (event as CustomEvent<{
          modelAuthorityChanged?: boolean
          providerRuntimeChanged?: boolean
        }>).detail
        if (detail?.modelAuthorityChanged === false) return
        // This handler is subscribed to BOTH events, and a provider-runtime
        // publish fires both: the runtime-changed one, handled a line of
        // dispatch ago, and this companion. Acting on it too invalidated the
        // authority twice and issued a second fresh load whose answer was
        // discarded as stale.
        if (detail?.providerRuntimeChanged === true) return
      }
      const desktopMode = readCodevalancheDesktopModeFromGlobal()
      if (!desktopMode.enabled) return
      // T02 (probe 1.1.85.2): an automatic CLI update lands at any moment, also
      // as a turn starts. It changes no account, key or connection, so the
      // authority stands: the list is read again behind the one on screen.
      // RETIRED HERE: retiring the authority for it -- the picker said
      // "Loading..." and the permission modes were read again for ~6 s, the
      // running turn's state was reset, and a Send pressed then was refused.
      if ((event as CustomEvent<{ cliAutoUpdated?: boolean } | null>).detail?.cliAutoUpdated === true) {
        void loadCodevalancheChatModels({ fresh: true })
        return
      }
      const nextSettingsRevision = modelAuthoritySettingsRevisionRef.current + 1
      modelAuthoritySettingsRevisionRef.current = nextSettingsRevision
      replaceStudioConversationChatAuthoritySurface({
        authorityRef: latestModelAuthoritySurfaceRef,
        nextAuthority: {
          workspaceId: input.selectedWorkspace.id,
          conversationKey: activeConversationKey,
          modelAuthorityIdentity,
          modelAuthorityEpoch: `${modelAuthorityIdentity}:${nextSettingsRevision}`,
        },
        onReplaced: () => {
          abortStaleModelAuthorityContinuations()
        },
      })
      modelDiscovery.invalidateModelAuthority()
      setModelAuthoritySettingsRevision(nextSettingsRevision)
      // Settings just changed: skip the server's probe cache so a newly
      // connected or removed provider is reflected immediately.
      void loadCodevalancheChatModels({ fresh: true })
    }
    // Lot C — C8: a wake (focus, shown, restored, back online — coalesced) re-asks
    // only when the list the picker shows is older than the host's 30 s cache.
    const unsubscribeModelsWake = subscribeToCodevalancheWake(
      () => modelDiscovery.loadCodevalancheChatModelsOnWake(),
    )
    window.addEventListener("codevalanche-desktop-local-ai-models-changed", reloadDesktopModels)
    window.addEventListener("codevalanche-desktop-settings-changed", reloadDesktopModels)
    // A provider signing in (Claude's browser login, Codex's ChatGPT login)
    // publishes the runtime-changed event, not the settings-changed one, so
    // the composer kept the model list from before the login until the app
    // was restarted (owner, 2026-09-02). Same fresh reload as a settings change.
    window.addEventListener(CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT, reloadDesktopModels)
    return () => {
      window.removeEventListener("codevalanche-desktop-local-ai-models-changed", reloadDesktopModels)
      window.removeEventListener("codevalanche-desktop-settings-changed", reloadDesktopModels)
      window.removeEventListener(CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT, reloadDesktopModels)
      unsubscribeModelsWake()
      modelDiscovery.cancelPending()
    }
  }, [activeConversationKey, loadCodevalancheChatModels, modelAuthorityIdentity, modelDiscovery])
  return { loadCodevalancheChatModels }
}
