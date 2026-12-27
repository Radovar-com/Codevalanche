import { classifyCodevalancheModelSelection, isCodevalancheAgentDefaultRunChoice, type CodevalancheRunModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import type { CodevalancheConfiguredConnectionInventory } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import { readCodevalancheReferenceEfforts } from "../codevalancheChatModelPolicy.ts"
import type { CodevalancheChatModelOption } from "../codevalancheStudioModelPickerCatalog.ts"

/**
 * The model whose reasoning levels the composer shows and sends. A catalog
 * model declares its own. A connected agent's model (Antigravity, Grok, Kimi)
 * has no catalog row: its levels are the ones the agent announced, kept on
 * its inventory reference. "Automatic" is the agent's own choice, without one.
 */
export function resolveAgentChatEffortModel(
  selectedChatModel: CodevalancheChatModelOption | null,
  choice: CodevalancheRunModelChoice | undefined,
  inventory: CodevalancheConfiguredConnectionInventory | null | undefined,
): CodevalancheChatModelOption | null {
  if (selectedChatModel || !choice || isCodevalancheAgentDefaultRunChoice(choice)) return selectedChatModel
  const entry = inventory?.entries.find(entry => entry.kind === "external_agent" && entry.connectionId === choice.connectionId
    && entry.driverId === choice.driverId && entry.harnessId === choice.harnessId)
  const reference = entry?.modelReferences.find(reference => {
    const model = classifyCodevalancheModelSelection(reference.modelId)
    return model.kind === "qualified" && model.driverId === choice.driverId && model.modelId === choice.modelId
  })
  return reference?.reasoningEfforts
    ? { id: reference.modelId, label: reference.label ?? choice.modelId, modelChoice: choice, ...readCodevalancheReferenceEfforts(reference) }
    : null
}
