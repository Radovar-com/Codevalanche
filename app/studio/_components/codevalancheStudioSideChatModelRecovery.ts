import type { CodevalancheModelChoice, CodevalancheRunModelChoice } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { classifyCodevalancheModelSelection, isCodevalancheAgentDefaultRunChoice } from "../../../lib/ai/codevalancheProviderContracts.ts"
import type { CodevalancheProviderConnectionEntry } from "../../../lib/ai/codevalancheProviderConnections.ts"
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog.ts"
import { resolveCodevalancheStudioDefaultRunnableModelId } from "./codevalancheStudioComposerModelReadiness.ts"
import { resolveCodevalancheStudioModelSelection } from "./codevalancheStudioResolvedModelSelection.ts"

export type CodevalancheSideChatModelSelection = Readonly<{ modelId: string | null; modelChoice: CodevalancheRunModelChoice | null }>
export type CodevalancheSideChatParentModel = CodevalancheSideChatModelSelection & Readonly<{
  workspaceId: string; conversationId: string; authorityIdentity: string; isCurrent: boolean
  /** The model's row says it reads images (a local model with its vision adapter). */
  seesImages?: boolean
}>
export type CodevalancheSideChatModelSource = Readonly<{ parent: CodevalancheSideChatParentModel | null }>

/** Recovery belongs only to the side chat; a valid choice of its own wins. */
export function resolveCodevalancheStudioSideChatModelRecovery(input: {
  selectedModelId: string | null
  selectedModelChoice: CodevalancheRunModelChoice | null
  parent: CodevalancheSideChatModelSelection | null
  options: readonly CodevalancheChatModelOption[]
  connections?: readonly CodevalancheProviderConnectionEntry[] | null
}): CodevalancheChatModelOption | null {
  const current = input.selectedModelChoice
  if (current && isCodevalancheAgentDefaultRunChoice(current)) return null
  const sameConnection = (a: CodevalancheModelChoice, b: CodevalancheModelChoice) =>
    a.connectionId === b.connectionId && a.driverId === b.driverId && a.harnessId === b.harnessId
      && a.harnessConnectionId === b.harnessConnectionId
  const runnable = (option: CodevalancheChatModelOption) => option.modelChoice !== undefined
    && resolveCodevalancheStudioDefaultRunnableModelId({ options: [option], connections: input.connections }) === option.id
  const selected = input.options.find(option => option.id === input.selectedModelId
    && resolveCodevalancheStudioModelSelection({ requestedModelId: option.id, options: [option], connections: input.connections }).runnable
    && (!current || sameConnection(option.modelChoice!, current) && option.modelChoice!.modelId === current.modelId))
  if (selected) return null
  const anchor = current ?? input.parent?.modelChoice
  if (!anchor || isCodevalancheAgentDefaultRunChoice(anchor)) return null
  // A restored ID can be newer than the saved choice, or the only thing
  // left of a local model. Never repair it across providers via the parent.
  const requested = classifyCodevalancheModelSelection(input.selectedModelId ?? "")
  if ("driverId" in requested && requested.driverId !== anchor.driverId) return null
  const candidates = input.options.filter(option => option.modelChoice && sameConnection(option.modelChoice, anchor) && runnable(option))
  const parent = input.parent
  const parentChoice = parent?.modelChoice
  const parentModel = parentChoice && !isCodevalancheAgentDefaultRunChoice(parentChoice) ? parentChoice.modelId : null
  return candidates.find(option => option.id === parent?.modelId && option.modelChoice!.modelId === parentModel)
    ?? candidates[0] ?? null
}
