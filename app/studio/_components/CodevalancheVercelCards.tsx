"use client"
import { Button } from "@/components/ui/button"
import { DecisionButton, useCompactDecisionCards } from "@/components/ui/decision-surface"
import { SETTINGS_CARD_CLASS } from "@/lib/ui/settings-layout-styles.ts"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime.ts"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { vercelApprovalTitleKey, type VercelConfirmationView, type VercelResultView } from "@/lib/desktop/codevalancheDesktopVercelView.ts"

export function VercelApprovalCard({request,busy,onConfirm,onCancel}:{request:VercelConfirmationView;busy:boolean;onConfirm:()=>void;onCancel:()=>void}) {
  useCodevalancheLocalization()
  const compact = useCompactDecisionCards()
  return <section className={`cv-decision-service ${SETTINGS_CARD_CLASS} px-3 py-2`} data-testid="vercel-approval">
    {compact ? null : <div className="cv-decision-service-head flex items-baseline justify-between gap-4"><h3 className="cv-decision-subtitle font-semibold">{t(vercelApprovalTitleKey(request))}</h3><span className="text-xs text-[var(--cv-fg-secondary)]">{t("settings.vercel.serviceName")}</span></div>}
    <p className="mt-3 text-[var(--cv-fg-secondary)]">{compact ? <>{t("settings.vercel.serviceName")} · </> : null}{request.scope} / {request.project} · {t(request.environment === "production" ? "settings.vercel.production" : "settings.vercel.previewEnvironment")}</p>
    <p className="mt-2">{request.source}</p>
    <pre dir="ltr" className="my-3 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] p-3 text-left text-xs">{request.files?.join("\n")}</pre>
    <p className="text-[var(--cv-fg-secondary)]">{t("settings.vercel.changeBody")}</p>
    {busy ? <p role="status" className="mt-4">{t("settings.plugins.loading")}</p> : <div className="cv-decision-service-actions mt-4 flex flex-wrap gap-2">
      <DecisionButton onClick={onConfirm}>{t("settings.vercel.confirm")}</DecisionButton>
      <DecisionButton variant="outline" onClick={onCancel}>{t("settings.vercel.cancel")}</DecisionButton>
    </div>}
  </section>
}
export function VercelResultCard({result}:{result:VercelResultView}) {
  useCodevalancheLocalization()
  const label = result.status === "ready" ? "settings.vercel.ready" : result.status === "build_failed" ? "settings.vercel.failed" : result.status === "cancelled" ? "settings.vercel.cancelled" : "settings.vercel.unverified"
  return <section className={`${SETTINGS_CARD_CLASS} p-4`} data-testid="vercel-result">
    <h3 className="text-platform-body-md font-semibold">{t("settings.vercel.serviceName")} · {result.project}</h3><p role="status" className="mt-3">{t(label)}</p>
    {result.mayHavePublished ? <p className="mt-2">{t("settings.vercel.uncertain")}</p> : null}
    {result.verified && result.url ? <Button variant="link" size="sm" asChild><a href={result.url} target="_blank" rel="noreferrer">{t("settings.vercel.openResult")} ↗</a></Button> : null}
    {result.log ? <pre dir="ltr" className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] p-3 text-left text-xs">{result.log}</pre> : null}
  </section>
}
