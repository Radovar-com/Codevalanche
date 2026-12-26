"use client"

import { useState, type MouseEvent, type ReactNode } from "react"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { StatusPill } from "@/components/ui/status"
import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { formatCodevalancheBytes } from "@/lib/localization/codevalancheDisplayFormat"
import { formatCodevalancheStudioNumber, translateCodevalancheStudio as t, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import type { WorkerDock, WorkerDockAlert, WorkerDockRow } from "./codevalancheStudioCoordinatorWorkerDockModel"

const STATUS_KEY = {
  working: "studio.decisions.working", queued: "studio.coordinator.dock.queued", limit: "studio.coordinator.dock.limit",
  checking: "studio.coordinator.dock.toCheck", checkFailed: "studio.coordinator.evidence.failedTitle", finished: "studio.decisions.canClose",
  paused: "studio.coordinator.pause.row", stopUnconfirmed: "studio.coordinator.why.stopUnconfirmed",
} as const

/**
 * B3 · Worker Dock in the Coordinator's own panel (never the composer, mandate §0): alerts in urgency order,
 * then the decisions (each its own card, passed in as `decisions`), then who works and who waits for a check;
 * the finished ones on demand. A row opens that agent's conversation.
 * Every grid here is one column of the panel's width (grid-cols-1): a bare `grid` grows to its longest one-line agent
 * name, and the decision cards beside it are then cut at the panel's edge.
 */
export function CodevalancheStudioCoordinatorWorkerDock(input: {
  /** The project whose dock this is: the finished rows opened in one project stay folded in another. */
  workspaceId: string
  dock: WorkerDock
  /** The decision cards, one per request: author, destination, actions and outcome of their own. */
  decisions: ReactNode
  /** Shown instead of the cards when nothing waits. */
  empty: ReactNode
  hrefOf(conversationId: string): string
  onOpen(event: MouseEvent<HTMLAnchorElement>, conversationId: string): void
}) {
  const { translator } = useCodevalancheStudioLocalization()
  const [finishedShownIn, setFinishedShownIn] = useState<string | null>(null)
  const showFinished = finishedShownIn === input.workspaceId
  const { dock } = input
  const alertText = (alert: WorkerDockAlert) => alert.kind === "store"
    ? t(alert.textKey as CodevalancheStudioLocaleKey, {
      needed: alert.needed === null ? "" : formatCodevalancheBytes(alert.needed, { locale: translator?.formattingLocale }),
      free: alert.free === null ? "" : formatCodevalancheBytes(alert.free, { locale: translator?.formattingLocale }) })
    : [t(alert.kind === "budget100" ? "studio.coordinator.dock.budget100" : "studio.coordinator.dock.budget80"),
      alert.estimatedRuns ? t("studio.coordinator.usage.estimated", { count: alert.estimatedRuns }) : null].filter(Boolean).join(" ")
  const row = (item: WorkerDockRow) => <li key={item.key}>
    <a className={cn("cv-sb-decision-row", PLATFORM_FOCUS_RING_INSET_CLASS)} data-testid="worker-dock-row" data-status={item.status}
      data-conversation-id={item.conversationId} href={input.hrefOf(item.conversationId)} onClick={event => input.onOpen(event, item.conversationId)}>
      <bdi className="cv-sb-decision-row-title">{item.title}</bdi>
      <span className="cv-sb-decision-row-line">{t(STATUS_KEY[item.status])}</span>
    </a>
  </li>
  const section = (id: string, heading: string, items: readonly WorkerDockRow[]) => items.length
    ? <section data-testid={`worker-dock-${id}`} aria-label={heading} className="grid grid-cols-1 gap-1">
      <h3 className="flex items-center gap-2 text-platform-caption font-medium text-[var(--cv-fg-muted)]">
        <span>{heading}</span><span className="tabular-nums">{formatCodevalancheStudioNumber(items.length)}</span></h3>
      <ul className="grid grid-cols-1">{items.map(row)}</ul>
    </section> : null
  return <div data-testid="worker-dock" aria-label={t("studio.coordinator.dock.label")} className="grid grid-cols-1 gap-3">
    {dock.alerts.length ? <div data-testid="worker-dock-alerts" className="grid grid-cols-1 gap-2">
      {dock.alerts.map(alert => <Banner key={alert.key} data-testid="worker-dock-alert" data-kind={alert.kind}
        tone={alert.kind === "budget80" ? "info" : "warning"}>{alertText(alert)}</Banner>)}
    </div> : null}
    {dock.decisions ? <section data-testid="worker-dock-decisions" aria-label={t("studio.decisions.waiting")} className="grid grid-cols-1 gap-2">
      <h3 className="flex items-center gap-2 text-platform-caption font-medium text-[var(--cv-fg-muted)]">
        <span>{t("studio.decisions.waiting")}</span>
        <StatusPill tone="warning" data-testid="worker-dock-decision-count">{formatCodevalancheStudioNumber(dock.decisions)}</StatusPill>
      </h3>
      {input.decisions}
    </section> : input.empty}
    {section("working", t("studio.decisions.working"), dock.working)}
    {section("to-check", t("studio.coordinator.dock.toCheck"), dock.toCheck)}
    {dock.finished.length ? <div className="grid grid-cols-1 gap-1">
      <Button type="button" variant="ghost" size="sm" className="justify-self-start" data-testid="worker-dock-show-finished"
        aria-expanded={showFinished} onClick={() => setFinishedShownIn(showFinished ? null : input.workspaceId)}>
        {showFinished ? t("studio.coordinator.dock.hideClosed") : t("studio.coordinator.dock.showClosed", { count: formatCodevalancheStudioNumber(dock.finished.length) })}
      </Button>
      {showFinished ? <ul className="grid grid-cols-1" data-testid="worker-dock-finished">{dock.finished.map(row)}</ul> : null}
    </div> : null}
  </div>
}
