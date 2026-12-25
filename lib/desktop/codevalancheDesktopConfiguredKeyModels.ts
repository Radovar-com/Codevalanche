import type { CodevalancheChatModelOption } from "../../app/studio/_components/codevalancheStudioModelPickerCatalog.ts"
import type { CodevalancheConfiguredConnectionInventory } from "../ai/codevalancheConfiguredConnections.ts"
import { arrangeCodevalancheCurrentChatModels } from "../ai/codevalancheCurrentChatModels.ts"
import { formatCodevalancheStudioModelIdAsName } from "../ai/codevalancheModelIdName.ts"

type ConfiguredKeyModelsAnswer = {
  models: CodevalancheChatModelOption[]
  catalogModels?: CodevalancheChatModelOption[]
  configuredConnectionInventory?: CodevalancheConfiguredConnectionInventory
}

const bare = (id: string) => id.slice(id.indexOf(":") + 1)

/**
 * The chat offers what a saved key's provider lists today (22 Dec 2026).
 *
 * The host reads each key's own model list, but only the "Your AIs" page showed
 * it: the chat kept the rows this build shipped with, so a new model waited for
 * an app release. A listed chat model without a row gets one, bound exactly like
 * the provider's rows that already run here; a provider with no such row is left
 * alone, because nothing says how its models would run. The host admits a run on
 * one by the same rule (`AiConnections::admit_listed_model`). Same rule for what is a
 * current chat model as that page, same hidden models.
 */
export function addCodevalancheConfiguredKeyModels<T extends ConfiguredKeyModelsAnswer>(answer: T): T {
  for (const entry of answer.configuredConnectionInventory?.entries ?? []) {
    if (entry.kind !== "api_key" || entry.managedConfiguration?.enabledForNewRuns === false) continue
    const driver = entry.driverId
    const rows = [...answer.models, ...(answer.catalogModels ?? [])].filter(row => row.provider === driver)
    const template = rows.find(row => row.providerStatus === "ready" && row.modelChoice?.driverId === driver && row.storedOnly !== true
      && row.harnessAvailability?.some(one => one.harnessId === row.modelChoice?.harnessId && one.executable))
    if (!template?.modelChoice) continue
    // An OpenAI key runs in Codex, which refuses a model its own live list does not name.
    const codex = driver === "openai" ? answer.models.filter(row => row.provider === "codex") : []
    const known = new Set(rows.map(row => row.id))
    const listed = entry.modelReferences.filter(reference => reference.source === "live-discovery"
      && reference.modelId.startsWith(`${driver}:`) && (!codex.length || codex.some(row =>
        (!row.connections?.length || row.connections.some(peer => peer.isActive)) && bare(row.id) === bare(reference.modelId))))
      .map(reference => ({ id: reference.modelId as string, label: reference.label }))
    const hidden = new Set<string>(entry.modelPresentation?.hiddenModelIds ?? [])
    const added = arrangeCodevalancheCurrentChatModels<{ id: string; label?: string }>([...rows, ...listed], { filter: true })
      .filter(row => !known.has(row.id))
      .map((row): CodevalancheChatModelOption => {
        const { contextWindow: _window, reasoningEfforts: _efforts, defaultReasoningEffort: _effort, isDefault: _default, ...shared } = template
        const modelId = bare(row.id)
        return { ...shared, id: row.id, label: row.label ?? formatCodevalancheStudioModelIdAsName(modelId),
          modelChoice: { ...template.modelChoice!, modelId } }
      })
    answer.models = [...answer.models, ...added.filter(row => !hidden.has(row.id))]
    if (answer.catalogModels) answer.catalogModels = [...answer.catalogModels, ...added]
  }
  return answer
}
