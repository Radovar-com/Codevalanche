"use client"

import { useState } from "react"
import { PropertyList } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton"
import { formatCodevalancheGroupedInteger } from "@/lib/localization/codevalancheDisplayFormat"
import { formatCodevalancheSettingsRelativeTime } from "@/lib/localization/codevalancheSettingsLocalization"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import type { ProjectsReceivedAtStart } from "@/lib/projects/codevalancheProjectsView"
import { codevalancheStudioReasoningEffortLabel } from "./codevalancheStudioReasoningEffortLabel"
import { codevalancheConfirmedModelLabel, codevalancheConversationModelLabel } from "./codevalancheStudioSidebarCardData.ts"
import { useCodevalancheStudioProjectsView } from "./useCodevalancheStudioProjectsView.ts"

const PART: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  instructions: "studio.coordinator.received.instructions", rules: "studio.coordinator.received.rules", index: "studio.coordinator.received.index", log: "studio.coordinator.received.log",
}
const SOURCE: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  agent: "studio.coordinator.received.sourceAgent", project: "studio.coordinator.received.sourceProject", coordinator: "studio.coordinator.received.sourceCoordinator",
}
const nothing = () => {}

/**
 * F08: what an agent received at its start, as the engine kept it; without `assignmentId`, what the next one would
 * receive now, from the same composition. What is missing is listed, and a model is "asked for" until its provider names it.
 */
export function CodevalancheStudioStartMemory({ workspaceId, assignmentId, className }: { workspaceId: string; assignmentId?: string; className?: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const [dialog, setDialog] = useState<"closed" | "open">("closed")
  const title = t(assignmentId ? "studio.coordinator.received.action" : "studio.coordinator.received.next")
  return <Dialog open={dialog === "open"} onOpenChange={next => setDialog(next ? "open" : "closed")}>
      <DialogTrigger asChild><Button type="button" variant="outline" size="sm" className={className} data-testid="start-memory">{title}</Button></DialogTrigger>
      <DialogContent data-testid="start-memory-dialog" className="max-h-(--ui-tall-dialog-max-height) overflow-y-auto">
        <DialogHeader><DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t(assignmentId ? "studio.coordinator.received.ownDetail" : "studio.coordinator.received.nextDetail")}</DialogDescription></DialogHeader>
        {dialog === "open" ? <Received workspaceId={workspaceId} assignmentId={assignmentId} /> : null}
      </DialogContent>
    </Dialog>
}

function Lines({ of }: { of: readonly string[] }) {
  return <ul className="grid list-disc gap-1 ps-4 text-[var(--cv-fg-secondary)]">{of.map((line, index) => <li key={index} dir="auto" className="[overflow-wrap:anywhere]">{line}</li>)}</ul>
}

function Received({ workspaceId, assignmentId }: { workspaceId: string; assignmentId?: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const [query] = useState(() => assignmentId ? { assignmentId } : undefined)
  const { data, loading, failed, reload } = useCodevalancheStudioProjectsView<ProjectsReceivedAtStart>({ workspaceId, view: "start", enabled: true, query, onAuthorizationFailure: nothing })
  if (!data) return failed ? <div className="grid justify-items-start gap-2"><p role="alert">{t("studio.projects.errors.failed")}</p><Button type="button" variant="outline" size="sm" onClick={() => void reload()}>{t("studio.core.tryAgain")}</Button></div>
    : loading ? <SkeletonRegion label={t("studio.core.loading")}><Skeleton className="h-24 w-full" /></SkeletonRegion> : null
  const number = (value: number) => formatCodevalancheGroupedInteger(value)
  const parts = data.parts ?? []
  const short = parts.filter(part => part.cut || part.omitted.length || part.withheld)
  const names = (kinds: readonly string[]) => kinds.flatMap(kind => PART[kind] ? [t(PART[kind])] : []).join(", ")
  const titles = (known: boolean) => data.earlier?.filter(agent => (agent.known !== false) === known).map(agent => agent.title).join(", ")
  const earlier = titles(true), unknown = titles(false)
  const { model } = data
  const rows = [
    ...(model?.requested ? [{ id: "asked", name: t("studio.coordinator.received.asked"), value: [codevalancheConversationModelLabel(model.requested), model.effort ? codevalancheStudioReasoningEffortLabel(model.effort) : null, model.source ? t(SOURCE[model.source]) : null].filter(Boolean).join(" · ") }] : []),
    ...(model ? [{ id: "confirmed", name: t("studio.coordinator.received.confirmed"), value: model.confirmed ? codevalancheConfirmedModelLabel(model.confirmed, model.requested) : t("studio.coordinator.received.notConfirmed") }] : []),
    ...(data.folders?.length ? [{ id: "folders", name: t("studio.coordinator.received.folders"), value: data.folders.map(folder => <bdi key={folder} dir="ltr" className="block">{folder}</bdi>) }] : []),
    ...(data.readOnly ? [{ id: "access", name: t("studio.projects.autonomy.title"), value: t("studio.coordinator.received.readOnly") }] : []),
    ...(data.atMs ? [{ id: "at", name: t("studio.coordinator.why.started"), value: formatCodevalancheSettingsRelativeTime(new Date(data.atMs).toISOString()) }] : []),
    ...parts.map(part => ({ id: part.kind, name: t(PART[part.kind]), value: !part.included ? t("studio.coordinator.received.nothing")
      : [t("studio.coordinator.received.amount", { included: number(part.included), total: number(part.total), bytes: number(part.bytes) }),
        part.kind === "instructions" ? t("studio.coordinator.received.version", { version: part.version.slice(0, 8) }) : null].filter(Boolean).join(" · ") })),
    ...(data.documents?.length ? [{ id: "documents", name: t("studio.coordinator.received.documents"), value: data.documents.map(name => <bdi key={name} dir="ltr" className="block">{name}</bdi>) }] : []),
  ]
  return <div className="grid min-w-0 gap-4 text-platform-label">
    {data.older?.length ? <p role="status" data-testid="start-memory-older">{t("studio.coordinator.received.older", { parts: names(data.older) })}</p> : null}
    {data.older === null && data.text ? <p role="status">{t("studio.coordinator.received.versionUnknown")}</p> : null}
    {earlier ? <p role="status" data-testid="start-memory-earlier">{t("studio.coordinator.received.earlier", { titles: earlier })}</p> : null}
    {unknown ? <p role="status">{t("studio.coordinator.received.earlierUnknown", { titles: unknown })}</p> : null}
    {rows.length ? <PropertyList rows={rows} /> : null}
    {short.map(part => <div key={part.kind} data-testid="start-memory-left" className="grid gap-1">
      <h3 className="font-medium">{t(PART[part.kind])}</h3>
      {part.cut ? <p>{t(part.kind === "log" ? "studio.coordinator.received.cutLog" : part.kind === "rules" && !assignmentId ? "studio.coordinator.received.ruleTooLong" : "studio.coordinator.received.cut")}</p> : null}
      {part.omitted.length ? <><p>{t("studio.coordinator.received.left", { count: number(part.total - part.included - (part.withheld ?? 0)) })}</p>
        <Lines of={part.omitted} />
        <p className="text-[var(--cv-fg-muted)]">{t("studio.coordinator.received.leftDetail")}</p></> : null}
      {part.withheld ? <><p>{t("studio.coordinator.received.withheld", { count: number(part.withheld) })}</p><Lines of={part.withheldShown ?? []} /></> : null}
    </div>)}
    {data.text ? <div className="grid min-w-0 gap-1"><h3 className="font-medium">{t("studio.coordinator.received.exact")}</h3>
      <pre dir="auto" tabIndex={0} aria-label={t("studio.coordinator.received.exact")} data-testid="start-memory-text" className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] p-3 font-sans text-platform-caption [overflow-wrap:anywhere]">{data.text}</pre></div>
      : data.text === null ? <p>{t("studio.coordinator.received.unknown")}</p> : null}
  </div>
}
