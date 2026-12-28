"use client"
import { useAgentChatVoiceModelReport } from "./useAgentChatVoiceModelReport.ts"
import { resolveAgentChatEffortModel } from "./agentChatEffortModel.ts"
import { useAgentChatActiveGoalRef } from "./agentChatGoalControlWiring"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { useMemo } from "react"
import { coerceChatModelIntelligence } from "@/app/studio/_components/CodevalancheStudioModelPicker"
import { resolveCodevalancheStudioDefaultRunnableModelId } from "@/app/studio/_components/codevalancheStudioComposerModelReadiness"
import { resolveCodevalancheStudioModelSelection } from "@/app/studio/_components/codevalancheStudioResolvedModelSelection"
import { adaptCodevalancheChatModelOptionToPolicy } from "@/lib/desktop/codevalancheDesktopModelPickerUiBridge"
import { listCodevalancheStudioHarnessAvailability, selectCodevalancheStudioStartHarness } from "@/app/studio/_components/codevalancheStudioStartHarnessModel"
import { findCodevalancheHarness } from "@/lib/ai/codevalancheHarnessRegistry"
import { useAgentChatNativePermissionDiscovery, useAgentChatNativePermissionPreference } from "./useAgentChatNativePermissionState"
import { applyCodevalancheStudioModelBindingSelections } from "./agentChatModelSelectionActions"
import { useCodevalancheFirstRunComposerBinding, readCodevalancheFirstRunComposerToken } from "../onboarding/useCodevalancheFirstRunComposerBinding.ts"
import type { useCodevalancheDesktopAgentRunActions } from "./useCodevalancheDesktopAgentRunActions"
import { useStudioRunAuthorityFence } from "./useStudioRunController"
import { useAgentChatGoalRegistry } from "./useAgentChatGoalRegistry"
import { useCodevalancheDesktopUsageLimitWarning } from "./useCodevalancheDesktopUsageLimitWarning"
import { resolveAiConnectionsSubscriptionUsageTarget } from "../../settings/_components/aiConnectionsSubscriptionUsageProjection.ts"
import type { useAgentChatSessionState } from "./useAgentChatSessionState"

export function useAgentChatModelAccess(
  input: AgentChatContainerProps,
  sessionState: ReturnType<typeof useAgentChatSessionState>,
  readDesktopAgentProjection: ReturnType<typeof useCodevalancheDesktopAgentRunActions>["readDesktopAgentProjection"],
) {
  const {
    coordinatorSurface, activeConversationKey, modelAuthorityIdentity, modelAuthorityEpoch,
    selectedChatModelReasoning, setChatModelAccountMemory, chatModelAccountSelections,
    chatModelHarnessSelections, setChatModelHarnessMemory, activeConversationKeyRef,
    activeModelAuthorityIdentityRef, activeModelAuthorityEpochRef, isActiveConversationChatStateCurrent,
    chat,
  } = sessionState

  // ONE owner for the run's authority, beside the one that owns its ownership.
  // Every capture, refusal, staleness check and continuation in this container
  // comes from here; nothing recomputes the four fields on its own.
  const {
    latestModelAuthorityIdentityRef,
    latestModelAuthoritySurfaceRef,
    captureModelAuthorityTicket,
    hasCurrentModelAuthority,
    rejectStaleModelAuthorityAction,
    captureCurrentModelAuthorityTicket,
    isModelAuthorityTicketCurrent,
    isRunModelAuthorityCurrent,
    runWithCurrentModelAuthority,
    abortStaleModelAuthorityContinuations,
    beginModelAuthorityContinuation,
  } = useStudioRunAuthorityFence({
    workspaceId: input.selectedWorkspace.id,
    activeConversationKey,
    modelAuthorityIdentity,
    modelAuthorityEpoch,
    isActiveConversationChatStateCurrent,
    boundConversationKeyRef: activeConversationKeyRef,
    boundModelAuthorityIdentityRef: activeModelAuthorityIdentityRef,
    boundModelAuthorityEpochRef: activeModelAuthorityEpochRef,
    setError: input.setError,
  })
  const firstRunBindingSelections = useCodevalancheFirstRunComposerBinding({
    raw: readCodevalancheFirstRunComposerToken(), workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId,
    conversationKey: activeConversationKey, options: chat.chatModelOptions, connections: chat.chatModelConnections,
    readOnlyCatalog: chat.chatModelsReadOnlyPresentation,
    accounts: chatModelAccountSelections, harnesses: chatModelHarnessSelections, nowMs: Date.now(),
    setAccounts: setChatModelAccountMemory, setHarnesses: setChatModelHarnessMemory,
  })
  const accountAdjustedChatModelOptions = useMemo(
    () => applyCodevalancheStudioModelBindingSelections(
      chat.chatModelOptions,
      firstRunBindingSelections.accounts,
      firstRunBindingSelections.harnesses,
    ),
    // The harness map is a real dependency: without it a harness change would be
    // read through a stale closure and the adjusted options would never move.
    [chat.chatModelOptions, firstRunBindingSelections.accounts, firstRunBindingSelections.harnesses],
  )
  // Identity-preserving: with no account choices this IS `chat`, so the
  // single-account world keeps today's object graph byte for byte.
  const chatWithAccountSelections = useMemo(
    () => accountAdjustedChatModelOptions === chat.chatModelOptions
      ? chat
      : { ...chat, chatModelOptions: [...accountAdjustedChatModelOptions] },
    [chat, accountAdjustedChatModelOptions],
  )
  /**
   * The row the composer falls back to when nothing was ever recorded, and the
   * row that wears the "Default" badge in the picker. ONE value for both, so
   * the badge can never name a model other than the one a fresh conversation
   * actually opens on. The host's own `isDefault` is preferred whenever it
   * names a row that can run; otherwise the first runnable row wins.
   */
  const terminalDefaultChatModelId = useMemo(
    () => resolveCodevalancheStudioDefaultRunnableModelId({
      options: accountAdjustedChatModelOptions,
      connections: chat.chatModelConnections,
      preferredModelId: accountAdjustedChatModelOptions.find((option) => option.isDefault === true)?.id ?? null,
    }),
    [accountAdjustedChatModelOptions, chat.chatModelConnections],
  )
  const catalogSelectedChatModel = accountAdjustedChatModelOptions.find((model) => model.id === chat.selectedChatModelId) ?? null
  const selectedChatModel = catalogSelectedChatModel && chat.selectedChatModelChoice ? { ...catalogSelectedChatModel, modelChoice: chat.selectedChatModelChoice } : catalogSelectedChatModel
  const selectedRunModelChoice = chat.selectedChatRunChoice ?? chat.selectedChatModelChoice ?? selectedChatModel?.modelChoice
  /**
   * 4B.3. Execution routing used to read `selectedChatModel?.modelChoice?.harnessId`
   * on its own while the composer's display and the Send gate read a separate
   * readiness resolution — the separation
   * `codevalancheStudioComposerModelReadiness.ts` declares in its own header.
   * Three readers, two derivations, and nothing structural stopping them from
   * disagreeing about which model, which harness and which account a prompt is
   * about to run on. This is the ONE resolution all three now read.
   *
   * It resolves against the CURRENT option list, so a selection whose row is gone
   * (a revoked credential, a disabled provider, a catalog refresh) resolves to
   * nothing rather than to another row — the selection is not silently moved, and
   * a refused selection carries no binding for routing to dispatch with.
   */
  const resolvedModelSelection = resolveCodevalancheStudioModelSelection({
    requestedModelId: chat.selectedChatModelId,
    options: accountAdjustedChatModelOptions,
    connections: chat.chatModelConnections,
  })
  /**
   * The resolution's binding first. The fallback is DISPLAY continuity, not a
   * dispatch path: a row that cannot run still has a harness worth naming in the
   * permissions panel and the follow-up capability, and the submit gate reads the
   * SAME resolution (`hasRunnableModel`), so a selection this resolver refuses
   * cannot be sent regardless of what is displayed beside it.
   */
  const selectedHarnessId = selectedRunModelChoice?.harnessId ?? resolvedModelSelection.harnessId ?? null
  // Primitives, not the `selectedChatModel` object itself (worker5,
  // 20260903 — "Checking permissions…" lingering). `selectedChatModel` is
  // re-derived via `.find()` on every render, including every streamed
  // event while a run is going, so a NEW object reference is common even
  // when the selected model has not actually changed. The effect below used
  // to depend on that object directly: each such render re-fired it, aborted
  // the in-flight fetch, and started a new one, which on a run whose events
  // arrive faster than one round trip could starve the fetch of a chance to
  // ever resolve — stuck on "Checking permissions…" for the run's whole
  // lifetime. This binding key already reduces every field the effect
  // actually reads to one primitive string; the effect below depends on it
  // (plus the two fields the fetch call needs directly) instead of the
  // object, which can only fire the effect the SAME number of times or fewer.
  const selectedChatModelId = selectedChatModel?.id ?? null
  useAgentChatVoiceModelReport({ input, chat, selectedChatModelId, isActiveConversationChatStateCurrent })
  const selectedChatModelConnectionId = selectedRunModelChoice?.connectionId ?? null
  const nativeDiscovery = useAgentChatNativePermissionDiscovery({
    input, selectedChatModelId, selectedHarnessId, selectedChatModelConnectionId, selectedRunModelChoice,
    // N29, 13 Oct: lets the first render bind the durable model's own row.
    chatModelOptions: accountAdjustedChatModelOptions,
    modelAuthorityEpoch, modelAuthorityIdentity,
  })
  const { codevalancheFirstSurface, permissionDiscovery, nativePermissionCatalog,
    nativePermissionDiscoveryStatus, runtimeInventory } = nativeDiscovery
  const chatModelHarnessAvailability = useMemo(
    () => listCodevalancheStudioHarnessAvailability(selectCodevalancheStudioStartHarness({
      inventory: runtimeInventory.inventory,
      loaded: runtimeInventory.loaded,
    })),
    [runtimeInventory.inventory, runtimeInventory.loaded],
  )
  // The harness's own display name, so the composer notice can say WHO hears
  // the message rather than "the agent".
  const selectedHarnessLabel = findCodevalancheHarness(selectedHarnessId ?? "")?.label ?? null
  // A task with no project starts at the harness default; a conversation in a
  // project inherits that project's last used mode, then the app-wide one.
  const nativePermissionEntryPoint = input.conversation?.projectlessTask === true
    ? "projectless-task" as const
    : "project" as const
  const { nativePermission, nativePermissionPreferredProfileId, nativePermissionAdmission, nativePermissionHasPendingSelection, dismissPermissionSaveError, shouldSuppressNativePermissionReport,
    handleSelectNativePermission, readNativePermissionForSubmit, finalizeNativePermissionForSubmit, adoptNativePermissionSelectionsForConversation } = useAgentChatNativePermissionPreference({
    input, selectedHarnessId, nativePermissionEntryPoint, modelAuthorityIdentity, discovery: nativeDiscovery, runningPrompt: chat.pendingPrompt,
    readReportedRunId: () => readDesktopAgentProjection(activeConversationKey)?.runId ?? null, coordinator: Boolean(coordinatorSurface), coordinatorOwn: !!coordinatorSurface && coordinatorSurface.conversationId === input.conversationId,
  })
  const selectedEffortModel = resolveAgentChatEffortModel(selectedChatModel, chat.selectedChatRunChoice ?? chat.selectedChatModelChoice, chat.chatConfiguredConnectionInventory)
  const selectedChatModelIntelligence = chat.selectedChatRunChoice ? null : coerceChatModelIntelligence(
    adaptCodevalancheChatModelOptionToPolicy(selectedEffortModel),
    selectedChatModelReasoning,
  )
  const {
    conversationGoals,
    activeGoal,
    resolveRunnableActiveGoalForRun,
    goalListVisible,
    goalActionPending,
    setGoalActionPending,
    goalControlState, captureGoalScope, isGoalScopeCurrent,
    goalNowMs,
    postGoalActionForConversation,
  } = useAgentChatGoalRegistry({
    authorityIdentity: modelAuthorityIdentity,
    workspaceId: input.selectedWorkspace.id,
    conversationId: input.conversationId,
    activeConversationKeyRef,
    setError: input.setError,
  })

  const activeGoalRef = useAgentChatActiveGoalRef(activeGoal)

  // Standing usage-limit banner for the selected model's subscription
  // provider (the composer card above the goal card). Derivation and
  // dismissal live in codevalancheDesktopUsageLimitWarning.ts.
  const targets = useMemo(() => (chat.chatConfiguredConnectionInventory?.entries ?? []).flatMap(entry => {
    const target = resolveAiConnectionsSubscriptionUsageTarget(entry, modelAuthorityIdentity)
    return target ? [target] : []
  }), [chat.chatConfiguredConnectionInventory, modelAuthorityIdentity])
  const usageLimitWarning = useCodevalancheDesktopUsageLimitWarning({
    selectedModelId: chat.selectedChatModelId ?? "",
    selectedConnectionId: selectedChatModelConnectionId,
    catalog: chat.chatModelConnections,
    targets,
    isRunningAgent: chat.isRunningAgent,
  })

  return {
    latestModelAuthorityIdentityRef, latestModelAuthoritySurfaceRef, captureModelAuthorityTicket,
    hasCurrentModelAuthority, rejectStaleModelAuthorityAction, captureCurrentModelAuthorityTicket,
    isModelAuthorityTicketCurrent, isRunModelAuthorityCurrent, runWithCurrentModelAuthority,
    abortStaleModelAuthorityContinuations, beginModelAuthorityContinuation,
    accountAdjustedChatModelOptions, chatWithAccountSelections, terminalDefaultChatModelId,
    selectedChatModel, selectedEffortModel, selectedRunModelChoice, resolvedModelSelection, selectedHarnessId,
    selectedChatModelId, nativeDiscovery, codevalancheFirstSurface, permissionDiscovery,
    nativePermissionCatalog, nativePermissionDiscoveryStatus, chatModelHarnessAvailability,
    selectedHarnessLabel, nativePermissionEntryPoint, nativePermission, nativePermissionPreferredProfileId,
    nativePermissionAdmission, nativePermissionHasPendingSelection, dismissPermissionSaveError, shouldSuppressNativePermissionReport,
    handleSelectNativePermission, readNativePermissionForSubmit, finalizeNativePermissionForSubmit,
    adoptNativePermissionSelectionsForConversation, selectedChatModelIntelligence, conversationGoals,
    activeGoal, resolveRunnableActiveGoalForRun, goalListVisible, goalActionPending, setGoalActionPending,
    goalControlState, captureGoalScope, isGoalScopeCurrent, goalNowMs, postGoalActionForConversation,
    activeGoalRef, usageLimitWarning,
  }
}
