"use client"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog"
import { selectQuotaRecoveryModels } from "./codevalancheQuotaRecovery"
import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS } from "./codevalancheStudioChatPanelShared"

export function CodevalancheQuotaRecoveryRow(input: {
  options: readonly CodevalancheChatModelOption[]
  selectedModelId: string
  onSelectModel: (id: string) => void
  onOpenModelPicker: () => void
}) {
  const { t } = useCodevalancheStudioLocalization()
  const { local, canSwitchProvider } = selectQuotaRecoveryModels(input.options, input.selectedModelId)
  return <div role="status" data-testid="quota-recovery-actions" className={`${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 pt-2 text-platform-caption text-[var(--cv-fg-secondary)]`}>
    <span className="min-w-0 flex-auto basis-72 [overflow-wrap:anywhere]">
      {t("studio.conversationAdvisory.wait")}{local || canSwitchProvider ? ". " + t("studio.conversationAdvisory.selectionDetail") : null}
    </span>
    {(local || canSwitchProvider) && <div className="flex max-w-full flex-wrap items-center gap-1">
      {local && <Button type="button" size="sm" variant="ghost" className="h-auto min-h-8 max-w-full whitespace-normal" onClick={() => input.onSelectModel(local.id)}>{t("studio.conversationAdvisory.local")}</Button>}
      {canSwitchProvider && <Button type="button" size="sm" variant="ghost" className="h-auto min-h-8 max-w-full whitespace-normal" onClick={input.onOpenModelPicker}>{t("studio.conversationAdvisory.switchProvider")}</Button>}
    </div>}
  </div>
}
