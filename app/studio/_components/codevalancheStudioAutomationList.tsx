import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { describeSchedule } from "@/lib/desktop/codevalancheDesktopAutomationSchedule.ts"
import { useId } from "react"
import { Play, Square, Trash2 } from "@/components/ui/icons"

import { Spinner } from "@/app/_components/Spinner"
import { Button } from "@/components/ui/button"
import { ConfirmMorph } from "@/components/ui/confirm-actions"
import { DisclosureChevron } from "@/components/ui/disclosure-chevron"
import { Switch } from "@/components/ui/switch"
import { Card } from "@/components/ui/card"
import { StatusPill } from "@/components/ui/status"
import type {
  CodevalancheDesktopAutomationOccurrenceEntry,
  CodevalancheDesktopAutomationRun,
} from "@/lib/desktop/codevalancheDesktopAutomationTypes.ts"
import { getCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef"
import { formatCodevalancheDateTime, resolveCodevalancheSystemTimeZone } from "@/lib/localization/codevalancheTimeFormat"
import type { CodevalancheChatModelOption } from "@/app/studio/_components/CodevalancheStudioModelPicker"
import {
  codevalancheStudioAutomationCopy,
  formatCodevalancheStudioAutomationRelativeTime,
  type CodevalancheStudioAutomationListItem,
  type CodevalancheStudioAutomationRead,
} from "./codevalancheStudioAutomationsData"
import {
  AutomationNotes, AutomationReview, AutomationRunHistory, automationRunTone, describeAutomationModel, describeAutomationRunOutcome,
  type AutomationRetryError,
} from "./codevalancheStudioAutomationRuns"
import { CodevalancheStudioAutomationError } from "./codevalancheStudioAutomationError"

export function CodevalancheStudioAutomationList(input: {
  items: CodevalancheStudioAutomationListItem[]
  /** The model list the form offers; a card names its model the same way. */
  models: readonly CodevalancheChatModelOption[]
  nowMs: number
  expandedRunsFor: string | null
  expandedRuns: CodevalancheDesktopAutomationRun[]
  /** Occurrences the native authority skipped or deferred (H-L6-04). Shown as their own rows, never as runs. */
  expandedOccurrences?: readonly CodevalancheDesktopAutomationOccurrenceEntry[]
  /** The cap both history requests used; a list that reached it may have older entries. */
  expandedHistoryLimit?: number
  /** The open history's read; without it the entries given are the whole answer. */
  historyRead?: CodevalancheStudioAutomationRead
  onRetryHistory?: () => void
  pendingRunId: string | null
  isStartPending?: (automationId: string) => boolean
  isTogglePending?: (automationId: string) => boolean
  pendingCancelId: string | null
  isCancelPending?: (automationId: string, runId: string) => boolean
  pendingRetryRunId?: string | null
  isRetryPending?: (automationId: string, runId: string) => boolean
  retryErrors?: readonly AutomationRetryError[]
  onToggleRuns: (automationId: string | null) => void
  onToggleEnabled: (item: CodevalancheStudioAutomationListItem, enabled: boolean) => void
  onRunNow: (item: CodevalancheStudioAutomationListItem, decision?: { id: string; allow: boolean }) => void
  onCancelRun: (item: CodevalancheStudioAutomationListItem) => void
  onRetryRun: (
    item: CodevalancheStudioAutomationListItem,
    run: CodevalancheDesktopAutomationRun,
    options: { useLatestDefinition: boolean },
  ) => void
  onEdit?: (item: CodevalancheStudioAutomationListItem) => void
  onDelete: (item: CodevalancheStudioAutomationListItem) => void
  /** Use inline ConfirmMorph instead of opening a stacked ConfirmDialog. */
  confirmDeleteInline?: boolean
  onUndoDelete?: (item: CodevalancheStudioAutomationListItem) => void
  onOpenRun: (run: CodevalancheDesktopAutomationRun) => void
}) {
  const { translator, t: studioT } = useCodevalancheStudioLocalization()
  const presentation = { ...getCodevalancheTimePresentation(), locale: translator.locale, timeZone: resolveCodevalancheSystemTimeZone() }
  const runsPrefix = useId()
  return (
    <div className="space-y-2">
      {/* A response may arrive after the owner hid the history or filtered out the card. */}
      {input.retryErrors?.map(error => input.expandedRunsFor === error.automationId && input.items.some(item => item.automation.id === error.automationId) ? null
        : <CodevalancheStudioAutomationError key={JSON.stringify([error.automationId, error.runId])} role="alert"
          message={error.message} detail={error.detail} className="text-ds-red" />)}
      {input.items.map((item) => {
        const { automation } = item
        const lastRun = item.lastRun
        const nextRunRelative = formatCodevalancheStudioAutomationRelativeTime(item.nextRunAt, input.nowMs)
        const modelLabel = /^atm_mission_[0-9a-f]{32}$/.test(automation.id)
          ? studioT("studio.remaining.automation.usesCoordinator")
          : describeAutomationModel(automation.modelId, input.models)
        const isExpanded = input.expandedRunsFor === automation.id
        const runsPanelId = `codevalanche-automation-runs-${runsPrefix}-${automation.id}`
        const starting = input.pendingRunId === automation.id || input.isStartPending?.(automation.id)
        const cancelableRunId = item.running ? item.runningRunId : automation.watch?.pendingId
        const canceling = input.pendingCancelId === automation.id
          || Boolean(cancelableRunId && input.isCancelPending?.(automation.id, cancelableRunId))
        const toggling = input.isTogglePending?.(automation.id)
        const queued = item.admissionPending && !item.cancelRequested
        const unconfirmed = item.running && item.recoveryUnconfirmed
        return (
          <Card key={automation.id}>
            <div className="flex min-w-0 flex-wrap-reverse items-end gap-x-3 gap-y-1">
              <div className="max-w-full flex-1">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <p dir="auto" className="min-w-0 [overflow-wrap:break-word] text-platform-label font-semibold text-ds-neutral-900">{automation.name}</p>
                  {unconfirmed ? (
                    <StatusPill tone="warning" aria-live="polite" data-testid={`automation-status-${automation.id}`}>
                      {studioT("studio.services.unknown")}
                    </StatusPill>
                  ) : item.running ? (
                    <StatusPill tone={queued ? "warning" : "accent"}
                      indicator={queued ? undefined : <Spinner className="size-[var(--cv-icon-sm)]" />}
                      aria-live="polite" data-testid={`automation-status-${automation.id}`}>
                      {item.cancelRequested
                        ? codevalancheStudioAutomationCopy.cancelStopping
                        : queued
                          ? studioT("studio.core.queuedFollowUpStateQueued")
                          : codevalancheStudioAutomationCopy.outcome.running}
                    </StatusPill>
                  ) : lastRun ? (
                    <StatusPill tone={automationRunTone(lastRun)} data-testid={`automation-status-${automation.id}`}
                      className={lastRun.outcome === "waiting_review" && !lastRun.recoveryUnconfirmed ? "font-semibold" : undefined}>
                      {describeAutomationRunOutcome(lastRun)}
                    </StatusPill>
                  ) : (
                    <StatusPill data-testid={`automation-status-${automation.id}`}>
                      {codevalancheStudioAutomationCopy.outcome.never}
                    </StatusPill>
                  )}
                </div>
                <AutomationReview item={item} busy={Boolean(starting || canceling)} onCancelRun={() => input.onCancelRun(item)} onRunNow={decision => input.onRunNow(item, decision)} />
                {automation.description ? <p className="mt-1 truncate text-platform-caption text-ds-neutral-500">{automation.description}</p> : null}
                <p className="mt-1 [overflow-wrap:anywhere] text-platform-caption text-ds-neutral-500">
                  {describeSchedule(automation.trigger, "", { translator, presentation })}
                  {item.nextRunAt ? <>{" · "}{studioT("studio.remaining.automation.nextRunLabel")}{": "}<time dateTime={item.nextRunAt}>{formatCodevalancheDateTime(item.nextRunAt, presentation)}</time>{" ("}{nextRunRelative}{") "}{codevalancheStudioAutomationCopy.nextRunSuffix}</> : null}
                  {modelLabel.trim() ? <>{" · "}{modelLabel}</> : null}
                  {" · "}<span className="inline-block max-w-full">{codevalancheStudioAutomationCopy.retryStrategy[automation.retryPolicy.strategy]}</span>
                  {automation.trigger.type === "schedule"
                    ? <>{" · "}{codevalancheStudioAutomationCopy.misfirePolicy[automation.misfirePolicy]}</>
                    : null}
                  {item.currentAttempt > 0 ? (
                    <>{" · "}{codevalancheStudioAutomationCopy.attemptLabel(
                      item.currentAttempt,
                      automation.retryPolicy.maxAttempts,
                      automation.retryPolicy.strategy,
                    )}</>
                  ) : null}
                </p>
                <AutomationNotes item={item} nowMs={input.nowMs} />
              </div>
              <div className="ms-auto flex shrink-0 items-center gap-2">
                {!item.running ? <Switch
                  checked={automation.enabled}
                  aria-busy={toggling || undefined}
                  aria-disabled={toggling || undefined}
                  className={toggling ? "cursor-progress opacity-50" : undefined}
                  aria-label={studioT("studio.automation.activeToggle", { name: automation.name })}
                  onCheckedChange={(checked) => input.onToggleEnabled(item, checked === true)}
                /> : null}
                {item.running && !item.runningRunId ? null : item.running ? (
                  <Button
                    type="button"
                    variant="secondary"
                    data-testid={`automation-cancel-${automation.id}`}
                    aria-busy={canceling || item.cancelRequested || undefined}
                    onClick={() => { if (!item.cancelRequested && !canceling) input.onCancelRun(item) }}
                  >
                    {canceling || item.cancelRequested
                      ? <Spinner className="me-1 size-[var(--cv-icon)]" />
                      : <Square className="me-1 size-[var(--cv-icon)]" aria-hidden />}
                    {item.cancelRequested ? codevalancheStudioAutomationCopy.cancelStopping : studioT("studio.core.cancel")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="secondary"
                    data-testid={`automation-run-now-${automation.id}`}
                    aria-busy={starting || undefined}
                    onClick={() => { if (!starting) input.onRunNow(item) }}
                  >
                    {starting ? <Spinner className="me-1 size-[var(--cv-icon)]" /> : <Play className="me-1 size-[var(--cv-icon)]" aria-hidden />}
                    {starting ? studioT("studio.core.loading") : automation.watch
                      ? studioT("studio.remaining.checkAgain") : studioT("studio.remaining.runNow")}
                  </Button>
                )}
              </div>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-3 text-platform-caption">
              <Button type="button" variant="ghost" size="sm" className="-ms-[var(--cv-space-3)] border-0" data-testid="automation-toggle-runs" aria-controls={runsPanelId} aria-expanded={isExpanded} onClick={() => input.onToggleRuns(automation.id)}>
                {studioT("studio.remaining.viewRuns")}
                <DisclosureChevron open={isExpanded} size="sm" />
              </Button>
              {input.onEdit ? <Button type="button" variant="unstyled" size="unstyled" className="rounded-sm text-platform-caption font-normal text-ds-neutral-700 underline-offset-2 hover:underline" onClick={() => input.onEdit?.(item)}>{studioT("studio.remaining.edit")}</Button> : null}
              {input.confirmDeleteInline ? (
                <ConfirmMorph
                  label={studioT("studio.core.delete")}
                  icon={<Trash2 className="size-[var(--cv-icon)] text-[var(--cv-danger)]" aria-hidden />}
                  question={`${studioT("studio.core.delete")}?`}
                  cancelLabel={studioT("studio.core.cancel")}
                  confirmLabel={studioT("studio.core.delete")}
                  doneLabel={studioT("studio.core.done")}
                  undoLabel={input.onUndoDelete ? studioT("studio.decisions.undo") : undefined}
                  onConfirm={() => input.onDelete(item)}
                  onUndo={input.onUndoDelete ? () => input.onUndoDelete?.(item) : undefined}
                />
              ) : (
                <Button type="button" variant="unstyled" size="unstyled" className="ms-auto inline-flex items-center gap-1 rounded-sm text-platform-caption font-normal text-ds-red underline-offset-2 hover:underline" onClick={() => input.onDelete(item)}>
                  <Trash2 className="size-[var(--cv-icon)]" aria-hidden /> {studioT("studio.core.delete")}
                </Button>
              )}
            </div>
            <section id={runsPanelId} hidden={!isExpanded} className="mt-3 space-y-1">
            {isExpanded ? (
              <AutomationRunHistory item={item} models={input.models} runs={input.expandedRuns} occurrences={input.expandedOccurrences ?? []}
                limit={input.expandedHistoryLimit} read={input.historyRead} onRetryRead={input.onRetryHistory} retryErrors={input.retryErrors}
                isRetryPending={runId => input.pendingRetryRunId === runId || Boolean(input.isRetryPending?.(automation.id, runId))}
                onRetryRun={(run, options) => input.onRetryRun(item, run, options)} onOpenRun={input.onOpenRun} />
            ) : null}
            </section>
          </Card>
        )
      })}
    </div>
  )
}
