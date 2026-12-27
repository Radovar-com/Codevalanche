import { classifyCodevalancheModelSelection, isCodevalancheAgentDefaultRunChoice, type CodevalancheModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheModelPreference } from "../../../../lib/ai/codevalancheModelPreference.ts"
import type { CodevalancheNativeFastModeCapability } from "../../../../lib/ai/codevalancheComposerFastModeCapability.ts"
import type { CodevalancheConnectionModelSettings } from "../../../../lib/desktop/settings/index.ts"
import type { CodevalancheChatModelOption } from "../../_components/codevalancheStudioModelPickerCatalog.ts"
import { canonicalizeCodevalancheAgentPersistedJson } from "../../../../lib/agent/codevalancheAgentPersistedJson.ts"
import { codevalancheAcpOptionsMatchModes } from "../../../../lib/desktop/codevalancheAcpAuthPolicy.ts"
import { arrangeCodevalancheCurrentChatModels } from "../../../../lib/ai/codevalancheCurrentChatModels.ts"
import { readCodevalancheReferenceEfforts } from "../../_components/codevalancheChatModelPolicy.ts"
import { formatCodevalancheStudioModelIdAsName } from "../../_components/codevalancheStudioResolvedModelSelection.ts"

export type AiConnectionModelDescriptor = CodevalancheChatModelOption & { readonly nativeFastMode?: CodevalancheNativeFastModeCapability }
export type AiConnectionModelRow = {
  readonly id: string
  readonly label: string
  readonly source: CodevalancheConfiguredConnection["modelReferences"][number]["source"]
  /** The id the person typed, for a model they added themselves (it is how they remove it). */
  readonly customModelId?: string
  readonly choice: CodevalancheModelChoice | null
  readonly visible: boolean
  readonly reasoningEfforts: readonly string[]
  readonly reasoningEffortLabels?: Readonly<Record<string, string>>
  readonly nativeFastMode?: CodevalancheNativeFastModeCapability
  readonly contextWindow?: CodevalancheChatModelOption["contextWindow"]
}

function binding(choice: CodevalancheModelChoice | null | undefined): string {
  return JSON.stringify([choice?.connectionId, choice?.driverId, choice?.modelId, choice?.harnessId, choice?.harnessConnectionId, choice?.options?.nativeSourceRef])
}

/** The provider's own name, unless it is only the id again: then the id written as a name, without a snapshot date. */
function readableModelName(label: string | null, modelId: string): string {
  const own = modelId.trim().replace(/^[a-z0-9-]+:(?=.)/iu, "")
  return label?.trim() && label.trim() !== own && label.trim() !== modelId.trim() ? label
    : formatCodevalancheStudioModelIdAsName(own.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/u, ""))
}

/** The same feed's references name this UUID. A same-brand descriptor never donates a binding or options. */
export function buildAiConnectionModelsOptions(input: {
  readonly entry: CodevalancheConfiguredConnection
  readonly models: readonly AiConnectionModelDescriptor[]
  readonly preference?: CodevalancheConnectionModelSettings
  readonly legacyHiddenModelIds?: readonly string[]
}) {
  const { entry } = input
  const preference = input.preference?.connectionId === entry.connectionId ? input.preference : undefined
  const hidden = new Set(preference?.hiddenModelIds ?? input.legacyHiddenModelIds ?? [])
  const nativeAlias = entry.kind === "native_account" && entry.modelSelection.kind === "native_alias" && entry.modelSelection.availability === "available" ? entry.modelSelection.choice : null
  const rows: AiConnectionModelRow[] = entry.modelReferences.filter(reference => !nativeAlias || !reference.choice || binding(reference.choice) !== binding(nativeAlias)).map(reference => {
    const selection = classifyCodevalancheModelSelection(reference.modelId)
    const ownChoice = reference.choice?.connectionId === entry.connectionId && reference.choice.driverId === entry.driverId
      && selection.kind === "qualified" && reference.choice.modelId === selection.modelId ? reference.choice : null
    const descriptor = input.models.find(model => model.id === reference.modelId)
    const declaration = reference.source !== "custom" && ownChoice && descriptor?.modelChoice && binding(ownChoice) === binding(descriptor.modelChoice) ? descriptor : null
    const custom = selection.kind === "qualified" ? preference?.userDeclaredModels?.find(model => model.rawModelId === selection.modelId) : null
    return { id: reference.modelId, label: custom?.label ?? readableModelName(reference.label ?? descriptor?.label ?? null, reference.modelId),
      source: reference.source, ...(reference.source === "custom" && selection.kind === "qualified" ? { customModelId: selection.modelId } : {}), choice: ownChoice, visible: !hidden.has(reference.modelId),
      reasoningEfforts: declaration?.reasoningEfforts ?? [], ...(entry.kind === "external_agent" && ownChoice ? readCodevalancheReferenceEfforts(reference) : {}),
      ...(declaration?.nativeFastMode ? { nativeFastMode: declaration.nativeFastMode } : {}),
      ...(reference.source !== "custom" && descriptor?.contextWindow ? { contextWindow: descriptor.contextWindow } : {}) }
  })
  // Your AIs (owner, 8 Nov 2026): only the chat models the provider serves today, newest first; the person's own declarations last.
  const models = arrangeCodevalancheCurrentChatModels(rows, { filter: entry.kind !== "local", own: row => row.source === "custom" })
  const nativeDefault = entry.kind !== "api_key" && entry.kind !== "local" && entry.modelSelection.kind === "agent_default" && entry.modelSelection.availability === "available"
    ? entry.modelSelection.choice : null
  const automatic = nativeDefault ?? nativeAlias
  const selection: CodevalancheModelPreference | null = preference?.selection ?? (automatic ? { modelChoice: automatic, reasoningEffort: null } : null)
  const selectedModel = selection && !isCodevalancheAgentDefaultRunChoice(selection.modelChoice)
    ? models.find(model => model.choice && binding(model.choice) === binding(selection.modelChoice as CodevalancheModelChoice)) ?? null : null
  const acp = entry.kind === "external_agent" && entry.driverId === "acp" && entry.harnessId === "acp"
  const modeOptions = acp ? entry.externalAgent?.modeOptions ?? [] : []
  const modeId = acp ? selection?.modelChoice.options?.modeId : undefined
  const modeUnavailable = modeId !== undefined && (typeof modeId !== "string" || !modeOptions.some(mode => mode.id === modeId))
  const selectionModelAvailable = selection ? isCodevalancheAgentDefaultRunChoice(selection.modelChoice)
    ? Boolean(nativeDefault && (acp
      ? nativeDefault.connectionId === selection.modelChoice.connectionId && nativeDefault.driverId === selection.modelChoice.driverId && nativeDefault.harnessId === selection.modelChoice.harnessId
      : canonicalizeCodevalancheAgentPersistedJson([nativeDefault.connectionId, nativeDefault.driverId, nativeDefault.harnessId, nativeDefault.options ?? {}])
        === canonicalizeCodevalancheAgentPersistedJson([selection.modelChoice.connectionId, selection.modelChoice.driverId, selection.modelChoice.harnessId, selection.modelChoice.options ?? {}])))
    : Boolean(nativeAlias && binding(nativeAlias) === binding(selection.modelChoice) && selection.reasoningEffort === null
      || selectedModel && (selection.reasoningEffort === null || selectedModel.reasoningEfforts.includes(selection.reasoningEffort))) : false
  const ownAcpSelection = !acp || Boolean(selection && selection.modelChoice.connectionId === entry.connectionId
    && selection.modelChoice.driverId === entry.driverId && selection.modelChoice.harnessId === entry.harnessId)
  const selectionAvailable = selectionModelAvailable && ownAcpSelection && !modeUnavailable
    && (!acp || codevalancheAcpOptionsMatchModes(selection?.modelChoice.options ?? {}, modeOptions))
  const automaticSelected = Boolean(selectionAvailable && selection && (isCodevalancheAgentDefaultRunChoice(selection.modelChoice) ? nativeDefault : nativeAlias && binding(nativeAlias) === binding(selection.modelChoice)))
  return { models, nativeDefault, nativeAlias, automaticSelected, selection, selectedModel, selectionAvailable,
    modeOptions, modeId, modeUnavailable, modeSelection: acp && selectionModelAvailable && ownAcpSelection ? selection : null,
    effectiveModelId: entry.modelSelection.availability === "available" ? entry.modelSelection.effectiveModelId : null }
}
