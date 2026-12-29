"use client"
import { EmptyState } from "@/components/ui/screen-states"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { DecisionButton, useCompactDecisionCards } from "@/components/ui/decision-surface"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { SETTINGS_CARD_CLASS } from "@/lib/ui/settings-layout-styles.ts"
import { translateCodevalancheStudio as t, formatCodevalancheStudioDateTime } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime.ts"
import { CodevalancheDesktopPluginIcon } from "../settings/_components/CodevalancheDesktopPluginIcons"
import type { ConnectedServiceAction, ConnectedServiceId } from "@/lib/generated/contracts/workspace-routes/service-panel-reads.ts"
export const SERVICE_NAMES: Record<ConnectedServiceId, string> = { supabase: "Supabase", notion: "Notion", vercel: "Vercel", cloudflare: "Cloudflare" }
function serviceActionLabel(action: ConnectedServiceAction) {
  const key = action.outcome === "success" ? action.operation : action.outcome === "running" ? "unknown" : action.outcome === "reconnect" ? "failed" : action.outcome
  return t(`studio.services.${key}`, { target: action.target })
}
export function ConnectedServiceActionRow({ action, onReconnect }: { action: ConnectedServiceAction; onReconnect?: () => void }) {
  useCodevalancheLocalization()
  const [details, setDetails] = useState(false)
  return <div data-testid="service-action-row" className="flex min-w-0 items-center gap-3 border-b border-[var(--cv-border-subtle)] px-4 py-3 text-platform-caption">
    <CodevalancheDesktopPluginIcon iconId={action.service} className="h-6 w-6" />
    <Button data-testid="service-action-details" variant="unstyled" size="unstyled" className="flex min-w-0 flex-1 items-baseline justify-start gap-3 text-start" onClick={() => setDetails(true)}>
      <strong className="shrink-0">{SERVICE_NAMES[action.service]}</strong><span className="truncate text-[var(--cv-fg-secondary)]">{serviceActionLabel(action)}</span>
    </Button>
    {action.link && action.outcome === "success" ? <Button data-testid="service-action-link" asChild variant="link" size="sm"><a href={action.link} target="_blank" rel="noreferrer">{t("studio.services.details")} ↗</a></Button> : null}
    {action.outcome === "reconnect" && onReconnect ? <Button data-testid="service-reconnect" variant="outline" size="sm" onClick={onReconnect}>{t("studio.services.reconnect")}</Button> : null}
    <Dialog open={details} onOpenChange={setDetails}><DialogContent><DialogHeader><DialogTitle>{SERVICE_NAMES[action.service]}</DialogTitle><DialogDescription>{serviceActionLabel(action)}</DialogDescription></DialogHeader><p>{action.target}</p><time dateTime={action.at}>{formatCodevalancheStudioDateTime(action.at)}</time></DialogContent></Dialog>
  </div>
}
// RV1 N1: a connected service asks for every change (S30-01) and the journal
// keeps each, so its card offers no "for the rest of this conversation".
export function ConnectedServiceApprovalCard({ service, target, detail, masked, pending, onOnce, onDeny }: { service: ConnectedServiceId; target: string; detail: string; masked?: boolean; pending: boolean; onOnce: () => void; onDeny: () => void }) {
  useCodevalancheLocalization()
  const compact = useCompactDecisionCards()
  return <article data-testid="service-approval" className={`cv-decision-service ${SETTINGS_CARD_CLASS} px-3 py-2`}>
    {compact ? null : <div className="cv-decision-service-head flex items-baseline justify-between gap-4"><h3 className="cv-decision-subtitle font-semibold">{t("studio.services.confirm", { target })}</h3><span className="text-platform-meta text-[var(--cv-fg-secondary)]">{SERVICE_NAMES[service]}</span></div>}
    {compact ? null : <div className="cv-decision-service-target mt-3 flex items-baseline justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-3 text-platform-caption"><strong>{SERVICE_NAMES[service]}</strong><span className="text-[var(--cv-fg-secondary)]">{target}</span></div>}
    <pre dir="ltr" className="my-3 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] p-3 text-start text-platform-caption">{detail}</pre>
    {masked ? <p data-testid="service-approval-masked" className="mb-2 text-platform-caption text-[var(--cv-fg-secondary)]">{t("studio.services.maskedNote")}</p> : null}
    <p className="text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.services.scopeNote", { service: SERVICE_NAMES[service] })}</p>
    {!pending ? <div className="cv-decision-service-actions mt-4 flex flex-wrap gap-2">
      <DecisionButton data-testid="service-approval-once" onClick={onOnce}>{t("studio.runCard.approval.allowOnce")}</DecisionButton>
      <DecisionButton data-testid="service-approval-deny" variant="outline" onClick={onDeny}>{t("studio.remaining.deny")}</DecisionButton>
    </div> : null}
  </article>
}
export function ConnectedServiceHistory({ actions }: { actions: ConnectedServiceAction[] }) {
  useCodevalancheLocalization()
  const [open, setOpen] = useState(false)
  const exportActions = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify({ format: "codevalanche.service-actions.v1", actions:actions.map(({id: _id,...action})=>action) }, null, 2)], { type: "application/json" }))
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = "service-actions.json"; anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return <>
    <div className="flex items-center gap-2 py-2"><Button size="sm" variant="ghost" onClick={() => setOpen(true)}>{t("studio.services.history")}</Button>{actions.length ? <Button data-testid="service-history-export" size="sm" variant="ghost" onClick={exportActions}>{t("studio.services.export")}</Button> : null}</div>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="max-h-[80vh] max-w-3xl overflow-auto"><DialogHeader><DialogTitle>{t("studio.services.history")}</DialogTitle><DialogDescription>{t("studio.services.title")}</DialogDescription></DialogHeader>{actions.length ? actions.map(action => <ConnectedServiceActionRow key={action.id} action={action} />) : <EmptyState message={t("studio.services.empty")} actionLabel={t("studio.core.close")} onAction={() => setOpen(false)} />}</DialogContent></Dialog>
  </>
}
