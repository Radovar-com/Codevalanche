"use client"

import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { Button } from "@/components/ui/button"
import { Check } from "@/components/ui/icons"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import type { CodevalancheConfiguredConnectionInventory } from "../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheRunModelChoice } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { normalizeConversationSearchNeedle } from "../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"
import { listAgentChatConfiguredPickerRows, matchesAgentChatConfiguredPickerChoice } from "./containers/agentChatNativeDefaultSelection.ts"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import { getCodevalancheStudioModelBrandDriverId } from "./codevalancheStudioModelPickerGroups.ts"
import { ProviderOptionLabel } from "./ProviderIcon.tsx"

export type CodevalancheStudioConfiguredModelPickerBinding = {
  onSelectRunModelChoice?: (choice: CodevalancheRunModelChoice, modelId?: string) => void
  configuredConnectionInventory?: CodevalancheConfiguredConnectionInventory | null
  selectedRunModelChoice?: CodevalancheRunModelChoice
}

export function CodevalancheStudioNativeDefaultModelOptions(input: {
  inventory?: CodevalancheConfiguredConnectionInventory | null
  selectedChoice?: CodevalancheRunModelChoice
  search?: string
  onSelect: (choice: CodevalancheRunModelChoice, modelId?: string) => void
}) {
  const search = normalizeConversationSearchNeedle(input.search ?? "")
  const rows = listAgentChatConfiguredPickerRows(input.inventory).filter(row => !search || [row.label, row.modelLabel, row.automatic ? t("settings.aiConnections.automatic") : ""].some(label => normalizeConversationSearchNeedle(label).includes(search)))
  return <>{rows.map(row => {
    const active = matchesAgentChatConfiguredPickerChoice(input.selectedChoice, row.choice, input.inventory)
    const label = row.automatic ? t("settings.aiConnections.automatic") : row.modelLabel
    return <Button key={JSON.stringify([row.connectionId, row.modelId ?? null])} variant="native" size="unstyled" type="button"
      data-testid={PLAYLIST_TEST_IDS.configuredModel(row.choice.harnessId ?? "unknown", row.connectionId, row.modelId ?? "native")}
      role="menuitemradio" aria-checked={active} data-configured-connection={row.connectionId} data-configured-model={row.modelId}
      data-native-automatic={row.automatic ? "true" : undefined} data-codevalanche-model-picker-item="true" data-codevalanche-model-picker-row="true"
      className={["flex min-h-[var(--cv-control-lg)] w-full flex-col justify-center gap-1 rounded-lg px-2 py-1 text-start text-platform-body sm:text-platform-caption text-[var(--cv-fg-secondary)] ui-hover-surface", PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS].join(" ")}
      onClick={() => input.onSelect(structuredClone(row.choice), row.modelId)}>
      <span className="flex w-full min-w-0 items-center gap-2"><ProviderOptionLabel provider={getCodevalancheStudioModelBrandDriverId({ provider: row.choice.driverId, id: row.modelId, label: row.modelLabel })}
        label={label} className="min-w-0 flex-1 font-medium" />{active ? <Check className="size-[var(--cv-icon)] shrink-0" /> : null}</span>
      <span className="block w-full truncate text-platform-body sm:text-platform-caption text-[var(--cv-fg-muted)]">{row.label}</span>
      {row.automatic && !row.modelId ? <span className="block w-full text-platform-body sm:text-platform-caption text-[var(--cv-fg-muted)]">{t("settings.aiConnections.modelEffectiveUnknown")}</span> : null}
    </Button>
  })}</>
}
