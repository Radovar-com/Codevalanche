"use client"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog"
import { selectQuotaRecoveryModels } from "./codevalancheQuotaRecovery"

export function CodevalancheQuotaRecoveryRow(input: {
  options: readonly CodevalancheChatModelOption[]
  selectedModelId: string
  onSelectModel: (id: string) => void
  onOpenModelPicker: () => void
}) {
  const { t } = useCodevalancheStudioLocalization()
  const { local, canSwitchProvider } = selectQuotaRecoveryModels(input.options, input.selectedModelId)
  return <div role="status" data-testid="quota-recovery-actions" className="mx-3 mb-2 flex flex-wrap items-center gap-2 border-b border-[var(--cv-border-subtle)] px-2 py-2 text-platform-caption text-[var(--cv-fg-secondary)]">
    <span className="min-w-0 flex-1">{t("studio.conversationAdvisory.wait")}{". "}{t("studio.conversationAdvisory.selectionDetail")}</span>
    {local && <Button type="button" size="sm" variant="ghost" onClick={() => input.onSelectModel(local.id)}>{t("studio.conversationAdvisory.local")}</Button>}
    {canSwitchProvider && <Button type="button" size="sm" variant="ghost" onClick={input.onOpenModelPicker}>{t("studio.conversationAdvisory.switchProvider")}</Button>}
  </div>
}
