"use client"
import { memo, useEffect, useInsertionEffect, useRef } from "react"
import { CodevalancheStudioModelPicker } from "@/app/studio/_components/CodevalancheStudioModelPicker"
import { CodevalancheStudioEffortPicker } from "@/app/studio/_components/CodevalancheStudioEffortPicker"
import { ContextWindowMeter } from "@/app/studio/_components/ContextWindowMeter"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import { getChatModelDefaultIntelligence, type ChatModelIntelligenceLevel, type CodevalancheChatModelPolicyOption } from "./codevalancheChatModelPolicy"
import { coordinatorEffortToLift, liftCoordinatorEffortOnce } from "./codevalancheCoordinatorEffort.ts"
import type { CodevalancheComposerSpeedSelectionSetter } from "./codevalancheComposerFastModeBinding"
import type { CodevalancheComposerFastModeAvailability } from "@/lib/ai/codevalancheComposerFastModeCapability"
import { coerceCodevalancheComposerEffortToContract, recomputeCodevalancheComposerEffortContract } from "@/lib/ai/codevalancheComposerFastModeCapability"
import { useCodevalancheModelFavorites } from "./useCodevalancheModelFavorites"
import { useCodevalancheModelFavoritesToggle } from "./useCodevalancheModelFavoritesToggle"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { isSameTranscriptRowValue } from "./transcript/transcriptTurnRowMemo"
import { isCodevalancheAgentDefaultRunChoice } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { useCodevalancheStudioCoordinatorConversationRole } from "./useCodevalancheStudioCoordinatorConversationRole.ts"

type ModelControlsInput = {
  input: CodevalancheStudioChatPanelProps
  modelPickerNotice?: string | null
  selectedChatModelEffortLevels: readonly ChatModelIntelligenceLevel[]
  selectedChatModelBaseEffortLevels: readonly ChatModelIntelligenceLevel[]
  selectedChatModelPolicyOption: CodevalancheChatModelPolicyOption | null
  fastModeAvailability: CodevalancheComposerFastModeAvailability
  fastModeEnabled: boolean
  fastModeValue: string | null
  fastModeBindingKey: string | null
  setFastModeSelection: CodevalancheComposerSpeedSelectionSetter
  retainedContextOccupancy: Parameters<typeof ContextWindowMeter>[0]["contextOccupancy"]
  isNewConversationDraft: boolean
  compaction?: Parameters<typeof ContextWindowMeter>[0]["compaction"]
  side?: "top" | "bottom"
}

const MODEL_CONTROL_INPUT_FIELDS = [
  "chatModelPickerAnchor", "availableChatModelIntelligenceSet", "chatModelHarnessAvailability", "providerConnections",
  "providerCatalogs", "defaultChatModelId", "chatModelPickerRef", "chatModelsStatus", "chatModelFallbackNote", "chatModelsLoadFailed",
  "onRetryChatModels", "providerUsageLimitFlags", "onSetChatModelPickerOpen", "onSelectChatModelIntelligence",
  "onSelectChatModelWithIntelligence", "onSelectChatModelId", "onSetChatModelPickerView", "chatModelPickerOpen",
  "orderedChatModelOptions", "nativeChatModelOptions", "chatModelAccountSelections", "selectedChatModelIntelligence",
  "selectedChatModelIntelligenceLabel", "selectedChatModel", "selectedChatModelId", "selectedChatModelShortLabel",
  "selectedChatModelTriggerShortLabel", "chatModelTriggerLabel", "chatModelTriggerTitle", "chatModelPickerView",
  "selectedWorkspace", "conversationId", "contextOccupancySnapshot",
  "selectedChatRunModelChoice", "onSelectChatRunModelChoice", "configuredConnectionInventory",
] as const satisfies readonly (keyof CodevalancheStudioChatPanelProps)[]

type ModelControlPanelInput = Pick<CodevalancheStudioChatPanelProps, typeof MODEL_CONTROL_INPUT_FIELDS[number]> & {
  desktopAgentProjection: Pick<NonNullable<CodevalancheStudioChatPanelProps["desktopAgentProjection"]>, "contextOccupancy"> | null
}
type ModelControlsViewInput = Omit<ModelControlsInput, "input"> & { input: ModelControlPanelInput }
type StableHandler = (...args: unknown[]) => unknown

/** Only fields read by the controls cross the memo boundary; actions stay current after a commit. */
export function CodevalancheStudioComposerModelControls(options: ModelControlsInput) {
  const latest = useRef(options)
  useInsertionEffect(() => { latest.current = options })
  const handlers = useRef(new Map<string, StableHandler>())
  function action(key: string, read: () => unknown) {
    let handler = handlers.current.get(key)
    if (!handler) {
      handler = (...args) => (read() as StableHandler)(...args)
      handlers.current.set(key, handler)
    }
    return handler
  }
  const input: Record<string, unknown> = {}
  for (const field of MODEL_CONTROL_INPUT_FIELDS) {
    const value = options.input[field]
    input[field] = typeof value === "function" ? action(field, () => latest.current.input[field]) : value
  }
  input.desktopAgentProjection = options.input.desktopAgentProjection
    ? { contextOccupancy: options.input.desktopAgentProjection.contextOccupancy } : null
  const next = {
    ...options,
    input,
    setFastModeSelection: action("fastMode", () => latest.current.setFastModeSelection),
    compaction: options.compaction ? {
      ...options.compaction,
      onArm: action("compaction.arm", () => latest.current.compaction?.onArm),
      onEarly: action("compaction.early", () => latest.current.compaction?.onEarly),
      onOpen: action("compaction.open", () => latest.current.compaction?.onOpen),
      onCompact: action("compaction.compact", () => latest.current.compaction?.onCompact),
    } : undefined,
  } as ModelControlsViewInput
  const reused = useRef<ModelControlsViewInput | null>(null)
  if (!reused.current || !isSameTranscriptRowValue(reused.current, next, 3)) reused.current = next
  return <MemoizedModelControls options={reused.current} />
}

const MemoizedModelControls = memo(function MemoizedModelControls({ options }: { options: ModelControlsViewInput }) {
  return <CodevalancheStudioComposerModelControlsView {...options} />
})

/** Model, effort and context controls share the same selected binding. */
function CodevalancheStudioComposerModelControlsView(options: ModelControlsViewInput) {
  useCodevalancheStudioLocalization()
  const modelFavorites = useCodevalancheModelFavorites()
  const toggleModelFavorite = useCodevalancheModelFavoritesToggle(modelFavorites)
  const {
    input, selectedChatModelEffortLevels, selectedChatModelBaseEffortLevels, selectedChatModelPolicyOption,
    fastModeAvailability, fastModeEnabled, fastModeValue, fastModeBindingKey, setFastModeSelection,
    retainedContextOccupancy, isNewConversationDraft,
  } = options
  const effortScope = JSON.stringify([input.selectedWorkspace?.id, input.conversationId, fastModeBindingKey])
  const previousEffortRef = useRef<{ scope: string; before: ChatModelIntelligenceLevel | null; coerced: ChatModelIntelligenceLevel | null } | null>(null)
  if (previousEffortRef.current?.scope !== effortScope) previousEffortRef.current = null
  const selectedNativeDefault = isCodevalancheAgentDefaultRunChoice(input.selectedChatRunModelChoice)
  // 1.1.73.4: the Coordinator has the effort picker of every chat and is never held low (Maintainer, 11 Nov: never lower
  // reasoning). The fixed "low" of 30 Oct is lifted once (`coordinatorEffortToLift`).
  const coordinator = useCodevalancheStudioCoordinator()
  const coordinatorComposer = !!coordinator && !!input.conversationId && coordinator.conversationId === input.conversationId
  // L7: the Coordinator's chat and each agent's window show the context of THEIR conversation: those turns run on
  // the model the project and the Coordinator gave them, not on what this composer happens to select.
  const agentWindow = useCodevalancheStudioCoordinatorConversationRole({ conversationId: input.conversationId, workspaceId: input.selectedWorkspace?.id }) === "agent"
  const contextBoundToConversation = coordinatorComposer || agentWindow
  const contextFromOtherModel = contextBoundToConversation && !!retainedContextOccupancy
    && retainedContextOccupancy.selectedModelId !== (selectedNativeDefault ? "" : input.selectedChatModelId ?? "")
  const liftTo = coordinatorComposer ? coordinatorEffortToLift({ selected: input.selectedChatModelIntelligence,
    levels: selectedChatModelEffortLevels, modelDefault: getChatModelDefaultIntelligence(selectedChatModelPolicyOption) }) : null
  const selectEffort = input.onSelectChatModelIntelligence
  useEffect(() => {
    if (liftTo && input.conversationId && liftCoordinatorEffortOnce(input.conversationId)) selectEffort(liftTo)
  }, [liftTo, input.conversationId, selectEffort])
  return (
    <div className="flex min-w-0 items-center justify-end gap-2">
      <CodevalancheStudioModelPicker
        side={options.side}
        anchor={input.chatModelPickerAnchor}
        availableIntelligenceSet={input.availableChatModelIntelligenceSet}
        harnessAvailability={input.chatModelHarnessAvailability ?? null}
        providerConnections={input.providerConnections ?? null}
        providerCatalogs={input.providerCatalogs ?? null}
        defaultModelId={input.defaultChatModelId ?? null}
        containerRef={input.chatModelPickerRef}
        disabled={input.chatModelsStatus === "loading"}
        fallbackNote={input.chatModelFallbackNote}
        loadFailed={input.chatModelsLoadFailed === true}
        onRetryLoad={input.onRetryChatModels}
        providerLimitFlags={input.providerUsageLimitFlags}
        onOpenChange={input.onSetChatModelPickerOpen}
        onSelectIntelligence={input.onSelectChatModelIntelligence}
        onSelectModelIntelligence={input.onSelectChatModelWithIntelligence}
        onSelectModelId={input.onSelectChatModelId}
        onSelectRunModelChoice={input.onSelectChatRunModelChoice}
        configuredConnectionInventory={input.configuredConnectionInventory}
        selectedRunModelChoice={input.selectedChatRunModelChoice}
        onViewChange={input.onSetChatModelPickerView}
        open={input.chatModelPickerOpen}
        orderedModelOptions={input.orderedChatModelOptions}
        modelFavorites={modelFavorites}
        onToggleFavorite={toggleModelFavorite}
        favoriteOriginalModelOptions={input.nativeChatModelOptions}
        favoriteAccountSelections={input.chatModelAccountSelections}
        selectedIntelligence={input.selectedChatModelIntelligence}
        selectedIntelligenceLabel={input.selectedChatModelIntelligenceLabel}
        selectedModel={input.selectedChatModel}
        selectedModelId={input.selectedChatModelId ?? ""}
        selectedModelShortLabel={input.selectedChatModelShortLabel}
        selectedModelTriggerShortLabel={input.selectedChatModelTriggerShortLabel}
        status={input.chatModelsStatus}
        triggerLabel={input.chatModelTriggerLabel}
        triggerTitle={options.modelPickerNotice ?? input.chatModelTriggerTitle}
        statusDetail={options.modelPickerNotice}
        view={input.chatModelPickerView}
        workspaceId={input.selectedWorkspace?.id || null} conversationId={input.conversationId}
      />
      <CodevalancheStudioEffortPicker
        side={options.side}
        levels={selectedChatModelEffortLevels}
        selected={input.selectedChatModelIntelligence}
        model={selectedChatModelPolicyOption}
        disabled={input.chatModelsStatus === "loading"}
        onSelect={input.onSelectChatModelIntelligence}
        fastMode={fastModeAvailability}
        fastModeEnabled={fastModeEnabled}
        fastModeValue={fastModeValue}
        onFastModeChange={(enabled, value) => {
          if (!fastModeBindingKey || !fastModeAvailability.available) return
          setFastModeSelection(enabled
            ? { bindingKey: fastModeBindingKey, value: value ?? fastModeAvailability.capability.parameterValue }
            : null)
          // From one faster speed to another the effort contract is the same.
          if (enabled && fastModeEnabled) return
          // Re-seat the selected effort against the contract the toggle
          // just produced. Without this a level the new contract does
          // not list would stay selected and be sent to the harness.
          const nextContract = recomputeCodevalancheComposerEffortContract({
            baseLevels: selectedChatModelBaseEffortLevels,
            baseDefaultLevel: selectedChatModelPolicyOption?.defaultReasoningEffort ?? null,
            capability: fastModeAvailability.capability,
            fastEnabled: enabled,
          })
          const prior = previousEffortRef.current
          const selected = !enabled && prior?.scope === effortScope && input.selectedChatModelIntelligence === prior.coerced
            ? prior.before : input.selectedChatModelIntelligence
          const nextEffort = coerceCodevalancheComposerEffortToContract(
            nextContract,
            selected,
          )
          previousEffortRef.current = enabled
            ? { scope: effortScope, before: input.selectedChatModelIntelligence, coerced: nextEffort }
            : null
          if (nextEffort && nextEffort !== input.selectedChatModelIntelligence) {
            input.onSelectChatModelIntelligence(nextEffort)
          }
        }}
      />
      {/* A context meter measures what a conversation has consumed. The
        new-task screen has no conversation yet, so the ring there could
        only ever read empty — a control that says nothing. It returns
        on every screen that has a run to measure. */}
      {isNewConversationDraft ? null : (
        <ContextWindowMeter
          selectedModelId={selectedNativeDefault ? "" : input.selectedChatModelId ?? ""}
          selectedModelChoice={selectedNativeDefault ? input.selectedChatRunModelChoice : input.selectedChatModel?.modelChoice ?? null}
          contextOccupancy={retainedContextOccupancy}
          bindTo={contextBoundToConversation ? "conversation" : "selection"}
          telemetryStatus={input.contextOccupancySnapshot?.status
            ?? (input.desktopAgentProjection?.contextOccupancy ? "completed" : null)}
          // RC-5: the effective window this machine loads, known before
          // the first run. The selected option carries it; a cloud model
          // carries none and the meter reads exactly as it did before.
          // L7: the composer's model window does not describe a reading taken on another model.
          effectiveContextWindow={selectedNativeDefault || contextFromOtherModel ? null : input.selectedChatModel?.contextWindow ?? null}
          compaction={selectedNativeDefault && !options.compaction?.available ? undefined : options.compaction}
        />
      )}
    </div>
  )
}
