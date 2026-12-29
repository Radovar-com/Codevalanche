"use client"

import { Button } from "@/components/ui/button"
import { X } from "@/components/ui/icons"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS } from "./codevalancheStudioChatPanelShared"

/** f63: under a plan the agent proposed in plan mode, one step to carry it out ("Implement plan"). */
export function CodevalanchePlanReadyRow(input: { onImplement: () => void; onRefine?: () => void; onDismiss?: () => void }) {
  const { t } = useCodevalancheStudioLocalization()
  return <div role="status" data-testid="plan-ready-row" className={`${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} flex shrink-0 flex-wrap items-center gap-2 py-2 text-platform-caption text-[var(--cv-fg-secondary)]`}>
    <span className="min-w-0 flex-auto basis-40 [overflow-wrap:anywhere]">{t("studio.planReady.ready")}</span>
    <div className="flex max-w-full flex-wrap items-center gap-2">
      {input.onRefine ? <Button type="button" variant="outline" size="sm" onClick={input.onRefine}>{t("studio.core.editMessage")}</Button> : null}
      <Button type="button" variant="default" size="sm" onClick={input.onImplement}>{t("studio.planReady.implement")}</Button>
      {input.onDismiss ? <Button type="button" variant="ghost" size="icon-sm" aria-label={t("studio.core.dismiss")} title={t("studio.core.dismiss")} onClick={input.onDismiss}><X aria-hidden="true" /></Button> : null}
    </div>
  </div>
}
