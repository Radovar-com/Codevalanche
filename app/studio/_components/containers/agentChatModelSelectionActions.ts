import { type Dispatch, type SetStateAction } from "react"
import type { StudioChatState } from "@/app/studio/_state/studioReducer"
import { createCodevalancheStudioMessage, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { coerceChatModelIntelligence, type ChatModelIntelligenceLevel, type CodevalancheChatModelOption } from "@/app/studio/_components/CodevalancheStudioModelPicker"
import { adaptCodevalancheChatModelOptionToPolicy } from "@/lib/desktop/codevalancheDesktopModelPickerUiBridge"
import { applyCodevalancheStudioModelAccountSelections, applyCodevalancheStudioModelHarnessSelections,
  isCodevalancheStudioModelHarnessExecutable, resolveCodevalancheStudioModelBindingSelection } from "@/app/studio/_components/codevalancheStudioModelPickerCatalog"
import { rememberCodevalancheStudioModelAccountSelections, type CodevalancheStudioModelAccountMemory } from "@/app/studio/_components/codevalancheStudioModelPickerAccountMemory"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { saveStudioAppLastModelPreference } from "./studioDurableUiStateClient.ts"
import { writeStoredAppModelPreference, type StudioChatWorkspaceModelPreference } from "./studioComposerDraftStorage"
import { saveStudioAppLastModelChoicePreference } from "./studioDurableUiStateClient.ts"
import { isCodevalancheAgentDefaultRunChoice, type CodevalancheRunModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { buildAgentChatRunChoiceSelection, listAgentChatConfiguredPickerRows } from "./agentChatNativeDefaultSelection.ts"
import type { StudioAction } from "../../_state/studioReducer.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "@/lib/generated/contracts/workspace-routes/index.ts"

type ComposerDraftPorts = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>
type ComposerController = ReturnType<typeof import("./useStudioComposerController").useStudioComposerController>
type ModelActionInput = {
  selectedWorkspace: { id: string }
  conversationId: string
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
}
type ResolverPorts = {
  input: ModelActionInput
  activeConversationKey: string
  modelAuthorityEpoch: string
  hasCurrentModelAuthority: () => boolean
  latestExplicitChatModelSelectionRef: { current: { conversationKey: string; modelAuthorityEpoch: string; modelId: string | null } }
  selectedChatModelReasoning: ChatModelIntelligenceLevel | null
  chat: StudioChatState
  chatWithAccountSelections: StudioChatState
  selectedChatModel: CodevalancheChatModelOption | null
  selectedChatModelIntelligence: ChatModelIntelligenceLevel | null
  accountAdjustedChatModelOptions: readonly CodevalancheChatModelOption[]
  composerDraftRef: ComposerDraftPorts["composerDraftRef"]
}

function saveConversationModelSelection(input: ModelActionInput, fields: Record<string, unknown>) {
  const route = codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param",
    input.selectedWorkspace.id, input.conversationId)
  void requestCodevalancheRoute(route, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(fields),
    keepalive: true,
    timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
  }).catch(() => undefined)
}

/** Owns explicit selection memory, durable model choice, and submit-time resolution. */
export function createAgentChatModelSelectionResolvers(ports: ResolverPorts) {
  const { input, activeConversationKey, modelAuthorityEpoch, hasCurrentModelAuthority, latestExplicitChatModelSelectionRef,
    selectedChatModelReasoning, chat, chatWithAccountSelections, selectedChatModel, selectedChatModelIntelligence,
    accountAdjustedChatModelOptions, composerDraftRef } = ports
  function rememberExplicitChatModelSelection(modelId: string) {
    if (!hasCurrentModelAuthority()) return
    latestExplicitChatModelSelectionRef.current = {
      conversationKey: activeConversationKey,
      modelAuthorityEpoch,
      modelId,
    }
  }
  function persistConversationModelSelection(preference: StudioChatWorkspaceModelPreference, choice?: CodevalancheRunModelChoice | null) {
    if (!hasCurrentModelAuthority()) return
    // A model picked anywhere -- on the New task page too (Q22: that pick was
    // never recorded) -- is the last model the person chose, and that is what
    // the next New task and a conversation without a model open on. Kept
    // durably and in the local cache the next draft reads synchronously.
    saveStudioAppLastModelPreference(preference)
    writeStoredAppModelPreference(preference)
    if (isDraftWorkspaceConversationId(input.conversationId)) return
    const reasoningEffort = preference.reasoningEffort ?? null
    if (choice?.modelId) {
      saveConversationModelSelection(input, { modelPreference: { modelChoice: choice, reasoningEffort } })
      return
    }
    saveConversationModelSelection(input, { modelId: preference.modelId, reasoningEffort })
  }
  function resolveChatModelSelectionForSubmit() {
    const capturedChoice = chat.selectedChatRunChoice ?? chat.selectedChatModelChoice
    if (capturedChoice) return { chat: chatWithAccountSelections, selectedChatModel: isCodevalancheAgentDefaultRunChoice(capturedChoice) ? null
      : selectedChatModel ? { ...selectedChatModel, modelChoice: capturedChoice } : null,
      selectedModelChoice: capturedChoice, selectedChatModelIntelligence: isCodevalancheAgentDefaultRunChoice(capturedChoice) ? null : selectedChatModelIntelligence }
    if (!hasCurrentModelAuthority()) {
      return {
        chat: chatWithAccountSelections,
        selectedChatModel: null,
        selectedModelChoice: composerDraftRef.current?.modelId === chat.selectedChatModelId
          ? composerDraftRef.current?.modelChoice
          : undefined,
        selectedChatModelIntelligence,
      }
    }
    const explicitSelection = latestExplicitChatModelSelectionRef.current
    const explicitModelId = explicitSelection.conversationKey === activeConversationKey &&
      explicitSelection.modelAuthorityEpoch === modelAuthorityEpoch
      ? explicitSelection.modelId
      : null
    const explicitModel = explicitModelId
      ? accountAdjustedChatModelOptions.find((model) => model.id === explicitModelId) || null
      : null
    const draftModelId = composerDraftRef.current?.modelId?.trim() || null
    const draftModel = draftModelId
      ? accountAdjustedChatModelOptions.find((model) => model.id === draftModelId) || null
      : null
    const submittedModelId = explicitModelId && explicitModel
      ? explicitModelId
      : !chat.selectedChatModelId && draftModelId && draftModel
        ? draftModelId
        : null
    const submittedModel = explicitModelId && explicitModel
      ? explicitModel
      : !chat.selectedChatModelId && draftModelId && draftModel
        ? draftModel
        : null
    if (submittedModelId && submittedModel) {
      const draftReasoningEffort = submittedModelId === draftModelId
        ? composerDraftRef.current?.reasoningEffort ?? null
        : null
      return {
        chat: submittedModelId === chat.selectedChatModelId
          ? chatWithAccountSelections
          : { ...chatWithAccountSelections, selectedChatModelId: submittedModelId },
        selectedChatModel: submittedModel,
        selectedModelChoice: submittedModel.modelChoice,
        selectedChatModelIntelligence: coerceChatModelIntelligence(
          adaptCodevalancheChatModelOptionToPolicy(submittedModel),
          draftReasoningEffort ?? selectedChatModelReasoning,
        ),
      }
    }
    return {
      chat: chatWithAccountSelections,
      selectedChatModel,
      selectedModelChoice: selectedChatModel
        ? (isCodevalancheStudioModelHarnessExecutable(selectedChatModel)
            ? composerDraftRef.current?.modelId === chat.selectedChatModelId && composerDraftRef.current?.modelChoice
              ? composerDraftRef.current?.modelChoice : selectedChatModel.modelChoice
            : undefined)
        : (composerDraftRef.current?.modelId === chat.selectedChatModelId
            ? composerDraftRef.current?.modelChoice
            : undefined),
      selectedChatModelIntelligence,
    }
  }
  return { rememberExplicitChatModelSelection, persistConversationModelSelection, resolveChatModelSelectionForSubmit }
}

type HandlerPorts = {
  input: ModelActionInput
  chat: StudioChatState
  activeConversationKey: string
  chatModelAccountSelections: Readonly<Record<string, string>>
  chatModelHarnessSelections: Readonly<Record<string, string>>
  setChatModelAccountMemory: Dispatch<SetStateAction<CodevalancheStudioModelAccountMemory>>
  setChatModelHarnessMemory: Dispatch<SetStateAction<CodevalancheStudioModelAccountMemory>>
  rejectStaleModelAuthorityAction: () => boolean
  hasCurrentModelAuthority: () => boolean
  handleSelectChatModelIdBase: ComposerController["handleSelectChatModelId"]
  handleSelectChatModelWithIntelligenceBase: ComposerController["handleSelectChatModelWithIntelligence"]
  handleSelectChatModelIntelligenceBase: ComposerController["handleSelectChatModelIntelligence"]
  patchActiveComposerDraft: ComposerDraftPorts["patchActiveComposerDraft"]
  resolvers: ReturnType<typeof createAgentChatModelSelectionResolvers>
  dispatch: (action: StudioAction) => void
  setSelectedChatModelReasoning: Dispatch<SetStateAction<ChatModelIntelligenceLevel | null>>
}

export function applyCodevalancheStudioModelBindingSelections(
  options: readonly CodevalancheChatModelOption[],
  accounts: Readonly<Record<string, string>>,
  harnesses: Readonly<Record<string, string>>,
) {
  return applyCodevalancheStudioModelHarnessSelections(
    applyCodevalancheStudioModelAccountSelections(options, accounts),
    harnesses,
  )
}

/** Owns atomic account/model/harness picker actions without owning model state. */
export function createAgentChatModelSelectionHandlers(ports: HandlerPorts) {
  const { input, chat, activeConversationKey, chatModelAccountSelections, chatModelHarnessSelections,
    setChatModelAccountMemory, setChatModelHarnessMemory, rejectStaleModelAuthorityAction, hasCurrentModelAuthority,
    handleSelectChatModelIdBase, handleSelectChatModelWithIntelligenceBase, handleSelectChatModelIntelligenceBase,
    patchActiveComposerDraft, resolvers } = ports
  const { rememberExplicitChatModelSelection, persistConversationModelSelection } = resolvers
  function handleSelectChatRunModelChoice(choice: CodevalancheRunModelChoice, modelId?: string): boolean {
    if (rejectStaleModelAuthorityAction()) return false
    const row = listAgentChatConfiguredPickerRows(chat.chatConfiguredConnectionInventory).find(row => JSON.stringify(row.choice) === JSON.stringify(choice) && row.modelId === modelId)
    if (!row) return false
    const selection = buildAgentChatRunChoiceSelection(choice, modelId)
    if (isCodevalancheAgentDefaultRunChoice(choice)) ports.dispatch({ type: "chat/setSelectedRunModelChoice", choice })
    else ports.dispatch({ type: "chat/setSelectedRunModelChoice", choice, modelId: modelId! })
    ports.setSelectedChatModelReasoning(null)
    patchActiveComposerDraft({ ...selection, reasoningEffort: null })
    const modelPreference = { modelChoice: structuredClone(choice), reasoningEffort: null }
    saveStudioAppLastModelChoicePreference(modelPreference)
    // The next start opens on this copy: left as it was, it showed the model
    // picked before this one while the saved choice was still being read.
    writeStoredAppModelPreference(isCodevalancheAgentDefaultRunChoice(choice) || !modelId ? null : { modelId, reasoningEffort: null })
    if (!isDraftWorkspaceConversationId(input.conversationId)) saveConversationModelSelection(input, { modelPreference })
    return true
  }
  // Answers whether the next message's model binding changed (false: refused or the same one).
  function handleSelectChatModelId(rawSelection: string): boolean {
    // A refused click has to SAY it was refused. This was a bare
    // `if (!hasCurrentModelAuthority()) return`: when the account or the model
    // settings changed under an open picker, the menu closed on click, the
    // trigger kept reading "Select AI model:", the composer draft was never
    // patched, and nothing anywhere told the user why. That is
    // indistinguishable from a dead control. `rejectStaleModelAuthorityAction`
    // is the same guard with the message the other imperative actions on this
    // container already surface.
    if (rejectStaleModelAuthorityAction()) return false
    const bindingSelection = resolveCodevalancheStudioModelBindingSelection({
      rawSelection,
      options: chat.chatModelOptions,
      accountSelections: chatModelAccountSelections,
      harnessSelections: chatModelHarnessSelections,
    })
    const modelId = bindingSelection.modelId
    const nextAccountSelections = bindingSelection.accountSelections
    const nextHarnessSelections = bindingSelection.harnessSelections
    if (nextAccountSelections !== chatModelAccountSelections) {
      setChatModelAccountMemory((previous) => rememberCodevalancheStudioModelAccountSelections(
        previous,
        activeConversationKey,
        nextAccountSelections,
      ))
    }
    if (nextHarnessSelections !== chatModelHarnessSelections) {
      // Per conversation, like the account: a harness picked here is not
      // what another conversation sends for the same driver.
      setChatModelHarnessMemory((previous) => rememberCodevalancheStudioModelAccountSelections(
        previous,
        activeConversationKey,
        nextHarnessSelections,
      ))
    }
    rememberExplicitChatModelSelection(modelId)
    const selection = handleSelectChatModelIdBase(modelId)
    if (nextAccountSelections !== chatModelAccountSelections
      || nextHarnessSelections !== chatModelHarnessSelections) {
      // The base decision above read the PRE-click projection (state updates
      // land next render). Re-patch the draft's binding with the just-chosen
      // account so the stored draft never lags the click it answered.
      if (bindingSelection.modelChoice) {
        patchActiveComposerDraft({ modelChoice: bindingSelection.modelChoice })
      }
    }
    persistConversationModelSelection({
      modelId: selection.modelId,
      reasoningEffort: selection.persistedReasoningEffort,
    }, bindingSelection.modelChoice)
    return selection.modelId !== chat.selectedChatModelId
      || nextAccountSelections !== chatModelAccountSelections || nextHarnessSelections !== chatModelHarnessSelections
  }
  function bindingForModel(modelId: string) {
    return resolveCodevalancheStudioModelBindingSelection({ rawSelection: modelId, options: chat.chatModelOptions,
      accountSelections: chatModelAccountSelections, harnessSelections: chatModelHarnessSelections }).modelChoice
  }
  // Both answer whether the composer took the pick (false: refused), so a
  // run that is working is handed only a level the composer itself kept.
  function handleSelectChatModelWithIntelligence(modelId: string, level: ChatModelIntelligenceLevel): boolean {
    if (!hasCurrentModelAuthority()) return false
    rememberExplicitChatModelSelection(modelId)
    if (handleSelectChatModelWithIntelligenceBase(modelId, level) === false) return false
    persistConversationModelSelection({ modelId, reasoningEffort: level }, bindingForModel(modelId))
    return true
  }
  function handleSelectChatModelIntelligence(level: ChatModelIntelligenceLevel): boolean {
    if (!hasCurrentModelAuthority()) return false
    if (!chat.selectedChatModelId) {
      input.setError(createCodevalancheStudioMessage("studio.core.selectAnAgentBeforeChoosingItsReasoningEffort"))
      return false
    }
    if (handleSelectChatModelIntelligenceBase(level) === false) return false
    persistConversationModelSelection({ modelId: chat.selectedChatModelId, reasoningEffort: level },
      chat.selectedChatModelChoice ?? bindingForModel(chat.selectedChatModelId))
    return true
  }
  return { applyCodevalancheStudioModelBindingSelections: (
    options: readonly CodevalancheChatModelOption[],
    accounts: Readonly<Record<string, string>>,
    harnesses: Readonly<Record<string, string>> = chatModelHarnessSelections,
  ) => applyCodevalancheStudioModelBindingSelections(options, accounts, harnesses), handleSelectChatModelId,
    handleSelectChatModelWithIntelligence, handleSelectChatModelIntelligence, handleSelectChatRunModelChoice }
}
