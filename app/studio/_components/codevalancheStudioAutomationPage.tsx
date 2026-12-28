"use client"

import type { ReactNode } from "react"
import { Pause, Pencil, Play, Square, Trash2 } from "@/components/ui/icons"
import { BusyIndicator } from "@/components/ui/screen-states"
import { Button } from "@/components/ui/button"
import { StatusPill } from "@/components/ui/status"
import { describeSchedule } from "@/lib/desktop/codevalancheDesktopAutomationSchedule.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheChatModelOption } from "./CodevalancheStudioModelPicker"
import { AutomationBeat, useAutomationNextRun, type AutomationPlace } from "./CodevalancheStudioAutomationCard"
import { codevalancheStudioAutomationCopy, type CodevalancheStudioAutomationListItem } from "./codevalancheStudioAutomationsData"
import { AutomationNotes, AutomationReview, automationRunTone, describeAutomationModel, describeAutomationRunOutcome } from "./codevalancheStudioAutomationRuns"

/** One automation, laid out like the page of a game: its picture, what it does, one main button, then its runs. */
export function AutomationPage({ item, place, models, nowMs, starting, canceling, toggling, history, onRunNow, onCancelRun, onToggle, onEdit, onDelete, onOpenPlace }: {
  item: CodevalancheStudioAutomationListItem
  place: AutomationPlace
  models: readonly CodevalancheChatModelOption[]
  nowMs: number
  starting: boolean
  canceling: boolean
  toggling: boolean
  history: ReactNode
  onRunNow: (decision?: { id: string; allow: boolean }) => void
  onCancelRun: () => void
  onToggle: (enabled: boolean) => void
  onEdit: () => void
  onDelete: () => void
  /** Without it the place is only named: Tasks has no page of its own to open. */
  onOpenPlace?: () => void
}) {
  const { t: studioT, translator } = useCodevalancheStudioLocalization()
  const { presentation, when } = useAutomationNextRun()
  const { automation, lastRun } = item
  const id = automation.id
  const model = /^atm_mission_[0-9a-f]{32}$/.test(id) ? studioT("studio.remaining.automation.usesCoordinator") : describeAutomationModel(automation.modelId, models)
  const queued = item.admissionPending && !item.cancelRequested
  const stopping = canceling || item.cancelRequested
  const facts: [string, ReactNode][] = [
    [studioT("studio.remaining.automation.nextRunLabel"), !automation.enabled ? studioT("studio.activity.automationPaused")
      : item.nextRunAt ? <time dateTime={item.nextRunAt}>{when(item.nextRunAt)}</time> : studioT("studio.automations.whenYouStart")],
    [studioT("studio.remaining.schedule"), describeSchedule(automation.trigger, "", { translator, presentation })],
    [studioT("studio.remaining.automation.runsIn"), onOpenPlace
      ? <Button type="button" variant="link" size="unstyled" className="cv-auto-link" data-testid="automation-open-project" onClick={onOpenPlace}><bdi>{place.name}</bdi></Button> : <bdi>{place.name}</bdi>],
    [studioT("studio.automations.lastRun"), item.running ? <StatusPill tone={item.recoveryUnconfirmed || queued ? "warning" : "accent"} aria-live="polite" data-testid={`automation-status-${id}`}>
      {item.recoveryUnconfirmed ? studioT("studio.services.unknown") : item.cancelRequested ? codevalancheStudioAutomationCopy.cancelStopping
        : queued ? studioT("studio.core.queuedFollowUpStateQueued") : codevalancheStudioAutomationCopy.outcome.running}</StatusPill>
      : lastRun ? <span className="cv-auto-last"><time dateTime={lastRun.startedAt}>{when(lastRun.startedAt)}</time>
        <StatusPill tone={automationRunTone(lastRun)} data-testid={`automation-status-${id}`}>{describeAutomationRunOutcome(lastRun)}</StatusPill></span>
        : codevalancheStudioAutomationCopy.outcome.never],
    ...(model.trim() ? [[studioT("studio.remaining.model"), model] as [string, ReactNode]] : []),
    ...(automation.retryPolicy.strategy === "none" ? [] : [[studioT("studio.remaining.onFailure"), <>
      {codevalancheStudioAutomationCopy.retryStrategy[automation.retryPolicy.strategy]}
      {item.currentAttempt > 0 ? <>{" · "}{codevalancheStudioAutomationCopy.attemptLabel(item.currentAttempt, automation.retryPolicy.maxAttempts, automation.retryPolicy.strategy)}</> : null}
    </>] as [string, ReactNode]]),
    ...(automation.trigger.type === "schedule" ? [[studioT("studio.remaining.ifCodevalancheWasClosed"), codevalancheStudioAutomationCopy.misfirePolicy[automation.misfirePolicy]] as [string, ReactNode]] : []),
  ]
  return <div className="cv-auto-page" data-testid="automation-page">
    <div className="cv-auto-top">
      <div className="cv-auto-picture"><AutomationBeat trigger={automation.trigger} workspaceId={place.workspaceId} off={!automation.enabled} big /></div>
      <div className="cv-auto-side">
        {automation.description ? <p className="cv-auto-about" dir="auto">{automation.description}</p> : null}
        <p className="cv-auto-text" dir="auto">{automation.instructions}</p>
        <AutomationReview item={item} busy={starting || canceling} plain onCancelRun={onCancelRun} onRunNow={onRunNow} />
        {!item.running ? <Button type="button" size="lg" className="cv-auto-run" data-testid={`automation-run-now-${id}`} aria-busy={starting || undefined}
          onClick={() => { if (!starting) onRunNow() }}>
          {starting ? <BusyIndicator decorative size="sm" /> : <Play aria-hidden />}
          {starting ? studioT("studio.core.loading") : studioT(automation.watch ? "studio.remaining.checkAgain" : "studio.remaining.runNow")}
        </Button> : item.runningRunId ? <Button type="button" size="lg" variant="secondary" className="cv-auto-run" data-testid={`automation-cancel-${id}`} aria-busy={stopping || undefined}
          onClick={() => { if (!stopping) onCancelRun() }}>
          {stopping ? <BusyIndicator decorative size="sm" /> : <Square aria-hidden />}
          {item.cancelRequested ? codevalancheStudioAutomationCopy.cancelStopping : studioT("studio.decisions.stop")}
        </Button> : null}
        <dl>{facts.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
        <AutomationNotes item={item} nowMs={nowMs} />
      </div>
    </div>
    <div className="cv-auto-top">
      <section className="cv-auto-runs"><h3>{studioT("studio.automations.recentRuns")}</h3>{history}</section>
      <section><h3>{studioT("studio.automations.thisAutomation")}</h3><div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" data-testid="automation-edit" onClick={onEdit}><Pencil aria-hidden />{studioT("studio.remaining.edit")}</Button>
        <Button type="button" variant="outline" data-testid="automation-pause" aria-busy={toggling || undefined} onClick={() => { if (!toggling) onToggle(!automation.enabled) }}>
          {automation.enabled ? <Pause aria-hidden /> : <Play aria-hidden />}{studioT(automation.enabled ? "studio.controls.goal.pause" : "studio.controls.goal.resume")}</Button>
        <Button type="button" variant="outline" data-testid="automation-delete" onClick={onDelete}><Trash2 aria-hidden />{studioT("studio.core.delete")}</Button>
      </div></section>
    </div>
  </div>
}
