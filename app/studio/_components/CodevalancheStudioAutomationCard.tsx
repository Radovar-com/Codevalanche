"use client"

import type { ReactNode } from "react"
import { StatusPill } from "@/components/ui/status"
import { BusyIndicator } from "@/components/ui/screen-states"
import { Switch } from "@/components/ui/switch"
import { formatCodevalancheScheduleTime, listCodevalancheScheduleDays, listCodevalancheScheduleWeekdays } from "@/lib/desktop/codevalancheDesktopAutomationSchedule.ts"
import type { CodevalancheDesktopAutomationTrigger } from "@/lib/desktop/codevalancheDesktopAutomationTypes.ts"
import { getCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { formatCodevalancheNearDateTime, formatCodevalancheWeekday } from "@/lib/localization/codevalancheTimeFormat"
import { CodevalancheStudioBoardProjectCard } from "./CodevalancheStudioBoardProjectCard"
import { CodevalancheStudioProjectIconMark, useCodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { codevalancheStudioAutomationCopy, type CodevalancheStudioAutomationListItem } from "./codevalancheStudioAutomationsData"

export type AutomationPlace = { readonly workspaceId: string; readonly name: string }

/** The last run, or the change it found, stands still until the person answers. */
export function automationWaitsForPerson({ automation, running, recoveryUnconfirmed, lastRun }: CodevalancheStudioAutomationListItem): boolean {
  if (running || recoveryUnconfirmed) return false
  return Boolean((automation.enabled && automation.watch?.pendingId) || lastRun?.pendingDiffApprovalId || lastRun?.outcome === "waiting_review")
}

/** When the next run comes, as people say it; without one, why there is none. */
export function useAutomationNextRun() {
  const { t: studioT, translator } = useCodevalancheStudioLocalization()
  const presentation = { ...getCodevalancheTimePresentation(), locale: translator.locale }
  return {
    translator,
    presentation,
    when: (at: string | number) => formatCodevalancheNearDateTime(at, presentation),
    line: (nextRunAt: string | number | null, enabled = true) => !enabled ? studioT("studio.activity.automationPaused")
      : nextRunAt ? studioT("studio.automations.next", { time: formatCodevalancheNearDateTime(nextRunAt, presentation) })
        : studioT("studio.automations.whenYouStart"),
  }
}

/** The picture of an automation: its hour and its seven days, in the project's own colour. */
export function AutomationBeat({ trigger, workspaceId, off, big }: { trigger: CodevalancheDesktopAutomationTrigger; workspaceId?: string; off?: boolean; big?: boolean }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const { presentation } = useAutomationNextRun()
  const icon = useCodevalancheStudioProjectIcon(workspaceId ?? "")
  const hue = icon && "color" in icon ? icon.color : null
  const days = listCodevalancheScheduleDays(trigger)
  return <span className="cv-board-thumb cv-auto-beat" data-big={big ? "" : undefined} data-off={off ? "" : undefined}
    ref={node => { node?.style.setProperty("--auto-hue", hue) }}>
    <strong>{trigger.type === "manual" ? studioT("studio.automations.onDemand")
      : trigger.preset === "hourly" ? studioT("studio.remaining.hourly") : formatCodevalancheScheduleTime(trigger.time, presentation)}</strong>
    <span className="cv-auto-week" aria-hidden="true">{listCodevalancheScheduleWeekdays(presentation).map((day, index) =>
      <i key={day.value} data-on={days[index] ? "" : undefined}>{formatCodevalancheWeekday(Date.UTC(2024, 0, 1 + index), { ...presentation, timeZone: "UTC" }, { weekday: "narrow" })}</i>)}</span>
  </span>
}

function CardStatus({ item }: { item: CodevalancheStudioAutomationListItem }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const testId = `automation-status-${item.automation.id}`
  if (item.recoveryUnconfirmed || (!item.running && item.lastRun?.recoveryUnconfirmed)) {
    return <StatusPill tone="warning" aria-live="polite" data-testid={testId}>{studioT("studio.services.unknown")}</StatusPill>
  }
  if (item.running) {
    const queued = item.admissionPending && !item.cancelRequested
    return <StatusPill tone={queued ? "warning" : "accent"} aria-live="polite" data-testid={testId}
      indicator={queued ? undefined : <BusyIndicator decorative size="sm" />}>
      {item.cancelRequested ? codevalancheStudioAutomationCopy.cancelStopping
        : studioT(queued ? "studio.core.queuedFollowUpStateQueued" : "studio.projectTabs.working")}
    </StatusPill>
  }
  if (automationWaitsForPerson(item)) return <StatusPill tone="warning" data-testid={testId}>{studioT("studio.boards.filterWaiting")}</StatusPill>
  if (item.lastRun?.outcome === "failed" || item.schedulerError) {
    return <StatusPill tone="danger" data-testid={testId}>{codevalancheStudioAutomationCopy.outcome.failed}</StatusPill>
  }
  return null
}

function AutomationPlaceLine({ place }: { place: AutomationPlace }) {
  const icon = useCodevalancheStudioProjectIcon(place.workspaceId)
  return <span className="cv-auto-place"><CodevalancheStudioProjectIconMark icon={icon} fallbackName={place.name} size={16} /><bdi>{place.name}</bdi></span>
}

export function AutomationCard({ item, place, toggling, onOpen, onToggle }: {
  item: CodevalancheStudioAutomationListItem
  place: AutomationPlace
  toggling: boolean
  onOpen: () => void
  onToggle: (enabled: boolean) => void
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const { line } = useAutomationNextRun()
  const { automation } = item
  return <CodevalancheStudioBoardProjectCard variant="tile" testId="automation-card" title={automation.name} tone={automationWaitsForPerson(item) ? "amber" : undefined} onOpen={onOpen}
    actions={<span className="cv-auto-switch"><Switch checked={automation.enabled} aria-busy={toggling || undefined} aria-disabled={toggling || undefined}
      className={toggling ? "cursor-progress opacity-50" : undefined}
      aria-label={studioT("studio.automation.activeToggle", { name: automation.name })} onCheckedChange={checked => onToggle(checked === true)} /></span>}>
    <AutomationBeat trigger={automation.trigger} workspaceId={place.workspaceId} off={!automation.enabled} />
    <span className="cv-board-info cv-auto-info">
      <b dir="auto">{automation.name}</b>
      <span>{line(item.nextRunAt, automation.enabled)}</span>
      <AutomationPlaceLine place={place} />
      <CardStatus item={item} />
    </span>
  </CodevalancheStudioBoardProjectCard>
}

export function AutomationIdeaCard({ trigger, name, ask, onOpen }: { trigger: CodevalancheDesktopAutomationTrigger; name: string; ask: string; onOpen: () => void }) {
  return <CodevalancheStudioBoardProjectCard variant="tile" testId="automation-idea" title={name} onOpen={onOpen} actions={null}>
    <AutomationBeat trigger={trigger} />
    <span className="cv-board-info cv-auto-info"><b>{name}</b><span className="cv-auto-ask">{ask}</span></span>
  </CodevalancheStudioBoardProjectCard>
}

/** How the automation being written will look in the list. */
export function AutomationPreview({ trigger, name, place, nextRunAt }: { trigger: CodevalancheDesktopAutomationTrigger; name: ReactNode; place: AutomationPlace; nextRunAt: number | null }) {
  const { line } = useAutomationNextRun()
  return <aside className="cv-auto-preview" aria-hidden="true" data-testid="automation-preview"><span className="cv-board-tile">
    <AutomationBeat trigger={trigger} workspaceId={place.workspaceId} />
    <span className="cv-board-info cv-auto-info"><b dir="auto">{name}</b><span>{line(nextRunAt)}</span><AutomationPlaceLine place={place} /></span>
  </span></aside>
}
