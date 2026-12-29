import type { CodevalancheConfiguredConnectionInventory } from "../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheRunModelChoice } from "../../../lib/ai/codevalancheProviderContracts.ts"

export type CodevalancheStudioConfiguredModelPickerBinding = {
  onSelectRunModelChoice?: (choice: CodevalancheRunModelChoice, modelId?: string) => void
  configuredConnectionInventory?: CodevalancheConfiguredConnectionInventory | null
  selectedRunModelChoice?: CodevalancheRunModelChoice
}
