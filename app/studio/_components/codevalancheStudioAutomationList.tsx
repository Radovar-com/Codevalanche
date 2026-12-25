import { BlankSlate } from "@/components/ui/blank-slate"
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
import { ErrorState, LoadingState } from "@/components/ui/screen-states"
import { StatusPill, type StatusTone } from "@/components/ui/status"
import {
  resolveCodevalancheDesktopAutomationRootRunId,
  resolveCodevalancheDesktopAutomationRunAttempt,
  type CodevalancheDesktopAutomationOccurrenceEntry,
  type CodevalancheDesktopAutomationRun,
} from "@/lib/desktop/codevalancheDesktopAutomationTypes.ts"
import { getCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef"
import { formatCodevalancheBytes } from "@/lib/localization/codevalancheDisplayFormat.ts"
import { formatCodevalancheDateTime, resolveCodevalancheSystemTimeZone } from "@/lib/localization/codevalancheTimeFormat"
import { uiEmptyStateCopy } from "@/lib/ui/copy"
import {
  getChatModelTriggerShortLabel,
  type CodevalancheChatModelOption,
} from "@/app/studio/_components/CodevalancheStudioModelPicker"
import { getCodevalancheStudioModelSourceLabel } from "@/app/studio/_components/codevalancheStudioModelPickerGroups"
import {
  buildCodevalancheStudioAutomationHistory,
  codevalancheStudioAutomationCopy,
  describeCodevalancheStudioAutomationOccurrenceNote,
  describeCodevalancheStudioAutomationRunFailure,
  formatCodevalancheStudioAutomationRelativeTime,
  type CodevalancheStudioAutomationListItem,
  type CodevalancheStudioAutomationRead,
} from "./codevalancheStudioAutomationsData"
import {
  describeCodevalancheStudioAutomationRunModel,
  describeCodevalancheStudioAutomationRunRevision,
  describeCodevalancheStudioAutomationRunTrigger,
  nameCodevalancheStudioAutomationModel,
} from "./codevalancheStudioAutomationRunLabels"
import { hideCodevalancheAutomationDecisionLine } from "@/lib/desktop/codevalancheDesktopAutomationDecisionLine"
import { CodevalancheStudioAutomationError } from "./codevalancheStudioAutomationError"

function outcomePresentation({ outcome, admissionState, recoveryUnconfirmed }: CodevalancheDesktopAutomationRun): StatusTone {
  if (recoveryUnconfirmed) return "warning"
  if (outcome === "running" && admissionState === "pending") return "warning"
  return outcome === "success" ? "success" : outcome === "waiting_review" ? "warning"
    : outcome === "failed" ? "danger" : outcome === "running" ? "accent" : "neutral"
}

function describeOutcome(run: CodevalancheDesktopAutomationRun): string {
  if (run.recoveryUnconfirmed) return studioT("studio.services.unknown")
  if (run.changeCheck === "unchanged") return studioT("studio.automation.changes.unchanged")
  if (run.changeCheck === "changed") return studioT("studio.automation.changes.changed")
  if (run.changeCheck === "unavailable") return codevalancheStudioAutomationCopy.outcome.failed
  if (run.outcome === "running" && run.admissionState === "pending") return studioT("studio.core.queuedFollowUpStateQueued")
  if (run.outcome === "skipped") {
    const reason = run.skipReason ? codevalancheStudioAutomationCopy.skipReason[run.skipReason] : null
    return reason ? `${codevalancheStudioAutomationCopy.outcome.skipped} - ${reason}` : codevalancheStudioAutomationCopy.outcome.skipped
  }
  if (run.outcome === "canceled" && run.interruptedByRestart) {
    return codevalancheStudioAutomationCopy.canceledInterruptedNotice
  }
  if (run.outcome === "failed" && run.interruptedByRestart) {
    return `${codevalancheStudioAutomationCopy.outcome.failed} - ${codevalancheStudioAutomationCopy.interruptedNotice}`
  }
  return codevalancheStudioAutomationCopy.outcome[run.outcome] || run.outcome
}

/**
 * The model a card or a run names, in the composer picker's words (Q19, Q68).
 * Auto reads "Auto"; a model the list does not offer any more keeps its id:
 * that id is the only name it has. A known model carries its source, as the
 * composer's trigger does ("Sonnet 5.5 · Claude subscription").
 */
function describeAutomationModel(modelId: string, models: readonly CodevalancheChatModelOption[]): string {
  return nameCodevalancheStudioAutomationModel({
    modelId,
    labelFor: (id) => {
      const model = models.find((candidate) => candidate.id === id)
      return model ? `${getChatModelTriggerShortLabel(model.label)} · ${getCodevalancheStudioModelSourceLabel(model)}` : null
    },
    translate: studioT,
  })
}

/**
 * One group per root run, newest chain first, attempts inside it oldest first.
 * A retry chain read out of order is unreadable: the point is to see attempt 1
 * fail and attempt 2 follow it.
 */
function groupRunsByRootRun(runs: CodevalancheDesktopAutomationRun[]) {
  const groups = new Map<string, CodevalancheDesktopAutomationRun[]>()
  for (const run of runs) {
    const rootRunId = resolveCodevalancheDesktopAutomationRootRunId(run)
    const bucket = groups.get(rootRunId)
    if (bucket) bucket.push(run)
    else groups.set(rootRunId, [run])
  }
  return [...groups.entries()].map(([rootRunId, chain]) => ({
    rootRunId,
    attempts: [...chain].sort((left, right) => left.startedAt.localeCompare(right.startedAt)),
  }))
}

function formatOccurrenceTime(ms: number): string {
  return formatCodevalancheDateTime(ms, getCodevalancheTimePresentation())
}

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
  pendingCancelId: string | null
  pendingRetryRunId: string | null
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
  const describeStopDecision = (verdict: CodevalancheDesktopAutomationRun["stopDecision"]) => {
    if (!verdict) return null
    if (verdict.decision === "invalid") return studioT("studio.remaining.automation.stopInvalid")
    const key = verdict.decision === "stop"
      ? "studio.remaining.automation.stopDecided"
      : "studio.remaining.automation.continueDecided"
    return studioT(key, { reason: verdict.reason })
  }
  const presentation = { ...getCodevalancheTimePresentation(), locale: translator.locale, timeZone: resolveCodevalancheSystemTimeZone() }
  const bytes = (value: number) => formatCodevalancheBytes(value, { locale: translator.locale, fixedUnit: "byte" })
  const runsPrefix = useId()
  const expandedOccurrences = input.expandedOccurrences ?? []
  const history = buildCodevalancheStudioAutomationHistory({
    groups: groupRunsByRootRun(input.expandedRuns),
    occurrences: expandedOccurrences,
    runsTruncated: input.expandedHistoryLimit !== undefined && input.expandedRuns.length >= input.expandedHistoryLimit,
    occurrencesTruncated: input.expandedHistoryLimit !== undefined && expandedOccurrences.length >= input.expandedHistoryLimit,
  })
  return (
    <div className="space-y-2">
      {input.items.map((item) => {
        const { automation } = item
        const lastRun = item.lastRun
        const lastStopDecision = describeStopDecision(lastRun?.stopDecision)
        const nextRunRelative = formatCodevalancheStudioAutomationRelativeTime(item.nextRunAt, input.nowMs)
        const modelLabel = /^atm_mission_[0-9a-f]{32}$/.test(automation.id)
          ? studioT("studio.remaining.automation.usesCoordinator")
          : describeAutomationModel(automation.modelId, input.models)
        const isExpanded = input.expandedRunsFor === automation.id
        const runsPanelId = `codevalanche-automation-runs-${runsPrefix}-${automation.id}`
        const queued = item.admissionPending && !item.cancelRequested
        const unconfirmed = item.running && item.recoveryUnconfirmed
        const reviewId = automation.enabled && !item.running && automation.watch?.pendingId
        const result = automation.watch?.result
        return (
          <Card key={automation.id}>
            <div className="flex min-w-0 items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <p className="truncate text-platform-label font-semibold text-ds-neutral-900">{automation.name}</p>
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
                    <StatusPill tone={outcomePresentation(lastRun)} data-testid={`automation-status-${automation.id}`}>
                      {describeOutcome(lastRun)}
                    </StatusPill>
                  ) : (
                    <StatusPill data-testid={`automation-status-${automation.id}`}>
                      {codevalancheStudioAutomationCopy.outcome.never}
                    </StatusPill>
                  )}
                </div>
                {automation.watch ? (
                  <div className="mt-1 space-y-1 text-platform-caption">
                    <p>{studioT("studio.automation.changes.label")} · {automation.watch.file}</p>
                    {lastRun?.changeCheck === "unavailable" ? <p role="status">{studioT("studio.automation.changes.unavailable")}</p> : null}
                    {automation.watch.declined && lastRun?.changeCheck === "changed" ? <p>{studioT("studio.services.denied")}</p> : null}
                    {automation.watch.resolution === "stopped" && lastRun?.changeCheck === "changed"
                      ? <p role="status">{studioT("studio.steps.status.stopped")}</p> : null}
                    {automation.watch.resolution === "stale" && lastRun?.changeCheck === "changed"
                      ? <p role="status">{studioT("studio.automation.changes.stale")}</p> : null}
                    {reviewId ? (
                      <>
                        {result ? (
                          <p data-testid="change-result">
                            <time dateTime={result.checkedAt}>{formatCodevalancheDateTime(result.checkedAt, presentation)}</time>
                            {" · "}<bdi dir="ltr">{result.previousBytes !== undefined ? <>{bytes(result.previousBytes)} → </> : null}{bytes(result.bytes)}</bdi>
                          </p>
                        ) : null}
                        <p role="status">{codevalancheStudioAutomationCopy.outcome.waiting_review}</p>
                        <p className="max-h-28 overflow-auto whitespace-pre-wrap break-words">{automation.instructions}</p>
                        {input.pendingRunId !== automation.id && input.pendingCancelId !== automation.id ? (
                          <div className="flex flex-wrap gap-2">
                            <Button type="button" size="sm" variant="secondary" data-testid="change-stop"
                              onClick={() => input.onCancelRun(item)}>
                              {studioT("studio.decisions.stop")}
                            </Button>
                            <Button type="button" size="sm" variant="secondary" data-testid="change-decline"
                              onClick={() => input.onRunNow(item, { id: reviewId, allow: false })}>
                              {studioT("studio.runCard.elicitation.decline")}
                            </Button>
                            <Button type="button" size="sm" data-testid="change-approve"
                              onClick={() => input.onRunNow(item, { id: reviewId, allow: true })}>
                              {studioT("studio.runCard.approval.allowOnce")}
                            </Button>
                          </div>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                ) : null}
                {automation.description ? <p className="mt-1 truncate text-platform-caption text-ds-neutral-500">{automation.description}</p> : null}
                <p className="mt-1 text-platform-caption text-ds-neutral-500">
                  {describeSchedule(automation.trigger, "", { translator, presentation })}
                  {item.nextRunAt ? <>{" · "}{studioT("studio.remaining.automation.nextRunLabel")}{": "}<time dateTime={item.nextRunAt}>{formatCodevalancheDateTime(item.nextRunAt, presentation)}</time>{" ("}{nextRunRelative}{") "}{codevalancheStudioAutomationCopy.nextRunSuffix}</> : null}
                  {modelLabel.trim() ? <>{" · "}{modelLabel}</> : null}
                  {" · "}{codevalancheStudioAutomationCopy.retryStrategy[automation.retryPolicy.strategy]}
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
                {item.cooldownUntil ? (
                  <p className="mt-1 text-platform-caption font-medium text-ds-neutral-900" data-testid={`automation-cooldown-${automation.id}`}>
                    {codevalancheStudioAutomationCopy.cooldownActive(
                      formatCodevalancheStudioAutomationRelativeTime(item.cooldownUntil, input.nowMs),
                    )}
                  </p>
                ) : null}
                {item.pendingRetry ? (
                  <p className="mt-1 text-platform-caption font-medium text-ds-neutral-900" data-testid={`automation-pending-retry-${automation.id}`}>
                    {automation.enabled
                      ? codevalancheStudioAutomationCopy.retryWaiting(
                        item.pendingRetry.attempt,
                        formatCodevalancheStudioAutomationRelativeTime(item.pendingRetry.at, input.nowMs),
                      )
                      : codevalancheStudioAutomationCopy.retryPaused}
                  </p>
                ) : null}
                {!item.pendingRetry && item.retryAttemptsExhausted ? (
                  <p className="mt-1 text-platform-caption text-ds-neutral-500" data-testid={`automation-retries-exhausted-${automation.id}`}>
                    {codevalancheStudioAutomationCopy.retryAttemptsExhaustedNotice(automation.retryPolicy.maxAttempts)}
                  </p>
                ) : null}
                {lastStopDecision ? <p className="mt-1 break-words text-platform-caption text-ds-neutral-500">{lastStopDecision}</p> : null}
                {lastRun?.error ? <CodevalancheStudioAutomationError compact message={describeCodevalancheStudioAutomationRunFailure(lastRun.error)} detail={lastRun.error} className="mt-1 text-platform-caption text-ds-red" /> : null}
                {item.schedulerError ? (
                  <div role="status" data-testid={`automation-scheduler-error-${automation.id}`}>
                    <CodevalancheStudioAutomationError compact message={studioT("studio.remaining.automation.schedulingFailed")} detail={item.schedulerError.code} className="mt-1 text-platform-caption text-ds-red" />
                  </div>
                ) : null}
                {item.evidenceErrors?.length ? (
                  <div role="status" data-testid={`automation-evidence-error-${automation.id}`}>
                    <CodevalancheStudioAutomationError compact message={studioT("studio.remaining.automation.evidenceDegraded")} detail={[...new Set(item.evidenceErrors.map(error => error.code))].join(", ")} className="mt-1 text-platform-caption text-ds-red" />
                  </div>
                ) : null}
                {lastRun?.pendingDiffApprovalId ? (
                  <p className="mt-1 text-platform-caption font-medium text-ds-neutral-900">{codevalancheStudioAutomationCopy.pendingDiffNotice}</p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {!item.running ? <Switch
                  checked={automation.enabled}
                  aria-label={studioT("studio.automation.activeToggle", { name: automation.name })}
                  onCheckedChange={(checked) => input.onToggleEnabled(item, checked === true)}
                /> : null}
                {item.running && !item.runningRunId ? null : item.running ? (
                  <Button
                    type="button"
                    variant="secondary"
                    data-testid={`automation-cancel-${automation.id}`}
                    aria-busy={input.pendingCancelId === automation.id || item.cancelRequested || undefined}
                    onClick={() => { if (!item.cancelRequested && input.pendingCancelId !== automation.id) input.onCancelRun(item) }}
                  >
                    {input.pendingCancelId === automation.id || item.cancelRequested
                      ? <Spinner className="me-1 size-[var(--cv-icon)]" />
                      : <Square className="me-1 size-[var(--cv-icon)]" aria-hidden />}
                    {item.cancelRequested ? codevalancheStudioAutomationCopy.cancelStopping : studioT("studio.core.cancel")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="secondary"
                    data-testid={`automation-run-now-${automation.id}`}
                    aria-busy={input.pendingRunId === automation.id || undefined}
                    onClick={() => { if (input.pendingRunId !== automation.id) input.onRunNow(item) }}
                  >
                    {input.pendingRunId === automation.id ? <Spinner className="me-1 size-[var(--cv-icon)]" /> : <Play className="me-1 size-[var(--cv-icon)]" aria-hidden />}
                    {input.pendingRunId === automation.id ? studioT("studio.core.loading") : automation.watch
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
                <Button type="button" variant="unstyled" size="unstyled" className="inline-flex items-center gap-1 rounded-sm text-platform-caption font-normal text-ds-red underline-offset-2 hover:underline" onClick={() => input.onDelete(item)}>
                  <Trash2 className="size-[var(--cv-icon)]" aria-hidden /> {studioT("studio.core.delete")}
                </Button>
              )}
            </div>
            <section id={runsPanelId} hidden={!isExpanded} className="mt-3 space-y-1">
            {isExpanded ? (
              <>
                {input.historyRead?.phase === "failed" ? (
                  <ErrorState testId="automation-history-error" retryLabel={studioT("studio.core.retry")} onRetry={() => input.onRetryHistory?.()}
                    message={<CodevalancheStudioAutomationError inline message={studioT("studio.remaining.automation.error.historyFailed")} detail={input.historyRead.error} />} />
                ) : null}
                {history.length === 0 && input.historyRead?.phase === "loading" ? (
                  <LoadingState label={studioT("studio.core.loading")} rows={2} testId="automation-history-loading" />
                ) : history.length === 0 ? input.historyRead?.phase === "failed" ? null : (
                  <BlankSlate size="sm" title={studioT(uiEmptyStateCopy.noAutomationRunsYet)} />
                ) : history.map((group) => group.kind === "occurrence" ? (
                  <div key={group.key} className="flex min-w-0 flex-wrap items-center gap-2 border-b border-[var(--cv-border-subtle)] py-2 last:border-b-0" data-testid={`automation-occurrence-${group.note.projectionId}`} data-disposition={group.note.disposition}>
                    <StatusPill>
                      {describeCodevalancheStudioAutomationOccurrenceNote(group.note, formatOccurrenceTime)}
                    </StatusPill>
                  </div>
                ) : (
                  <div key={group.key} className="border-b border-[var(--cv-border-subtle)] py-1 last:border-b-0" data-testid={`automation-run-group-${group.rootRunId}`}>
                    {group.attempts.map((run) => {
                      const uncertainRun = unconfirmed && run.runId === item.runningRunId
                      const presentation = uncertainRun ? "warning" : outcomePresentation(run)
                      const stopDecision = describeStopDecision(run.stopDecision)
                      const attempt = resolveCodevalancheDesktopAutomationRunAttempt(run)
                      const canRetry = !automation.watch && !run.definition?.watchFile && !run.recoveryUnconfirmed
                        && (run.outcome === "failed" || run.outcome === "canceled")
                      // Q68 (lot D · D2): the picker's model name, and the
                      // settings version only when it is not the current one.
                      const runModel = describeCodevalancheStudioAutomationRunModel(
                        run,
                        (modelId) => describeAutomationModel(modelId, input.models),
                      )
                      const earlierSettings = describeCodevalancheStudioAutomationRunRevision(run, automation.revision, studioT)
                      return (
                        <div key={run.runId} className="flex min-w-0 flex-wrap items-center gap-2 py-1">
                          {group.attempts.length > 1 ? (
                            <StatusPill data-testid={`automation-run-attempt-${run.runId}`}>
                              {studioT("studio.remaining.automation.attempt", { attempt })}
                            </StatusPill>
                          ) : null}
                          <span className="text-platform-caption text-ds-neutral-500">
                            {formatCodevalancheDateTime(run.startedAt, getCodevalancheTimePresentation())}
                          </span>
                          <StatusPill
                            data-testid={`automation-run-trigger-${run.runId}`}
                            title={run.triggerFired === "catch_up" && run.scheduledFor
                              ? codevalancheStudioAutomationCopy.catchUpNotice(
                                formatCodevalancheDateTime(run.scheduledFor, getCodevalancheTimePresentation()),
                              )
                              : undefined}
                          >
                            {describeCodevalancheStudioAutomationRunTrigger(run, studioT)}
                          </StatusPill>
                          <StatusPill tone={presentation} data-testid={`automation-run-outcome-${run.runId}`}>
                            {uncertainRun ? studioT("studio.services.unknown") : describeOutcome(run)}
                          </StatusPill>
                          {runModel ? (
                            <StatusPill
                              data-testid={`automation-run-model-${run.runId}`}
                            >
                              {runModel}
                            </StatusPill>
                          ) : null}
                          {earlierSettings ? (
                            <StatusPill
                              title={earlierSettings.title}
                              data-testid={`automation-run-settings-${run.runId}`}
                            >
                              {earlierSettings.label}
                            </StatusPill>
                          ) : null}
                          {stopDecision ? <span className="min-w-0 break-words text-platform-caption text-ds-neutral-500">{stopDecision}</span> : null}
                          {run.summary || run.deliveryResolution ? (
                            <span className="min-w-0 flex-1 truncate text-platform-caption text-ds-neutral-500">
                              {run.deliveryResolution === "source_succeeded"
                                ? studioT("studio.remaining.automation.retrySourceSucceeded")
                                : run.deliveryResolution === "source_waiting_review"
                                  ? studioT("studio.remaining.automation.retrySourceWaitingReview")
                                  : hideCodevalancheAutomationDecisionLine(run.summary ?? "")}
                            </span>
                          ) : null}
                          {canRetry && !item.running && input.pendingRetryRunId !== run.runId ? (
                            <>
                              {run.definition ? <Button variant="unstyled" size="unstyled"
                                type="button"
                                className="rounded-sm text-platform-caption font-normal text-ds-neutral-700 underline-offset-2 hover:underline disabled:opacity-50"
                                data-testid={`automation-retry-${run.runId}`}
                                title={run.definition ? undefined : codevalancheStudioAutomationCopy.retryRefusal.captured_definition_unavailable}
                                onClick={() => input.onRetryRun(item, run, { useLatestDefinition: false })}
                              >
                                {studioT("studio.remaining.retry")}
                              </Button> : null}
                              <Button variant="unstyled" size="unstyled"
                                type="button"
                                className="rounded-sm text-platform-caption font-normal text-ds-neutral-700 underline-offset-2 hover:underline disabled:opacity-50"
                                data-testid={`automation-retry-latest-${run.runId}`}
                                onClick={() => input.onRetryRun(item, run, { useLatestDefinition: true })}
                              >
                                {studioT("studio.remaining.runLatestDefinition")}
                              </Button>
                            </>
                          ) : null}
                          {run.conversationId && run.outcome !== "skipped" ? (
                            <Button type="button" variant="unstyled" size="unstyled" className="rounded-sm text-platform-caption font-normal text-ds-neutral-700 underline-offset-2 hover:underline" onClick={() => input.onOpenRun(run)}>{studioT("studio.remaining.openThread")}</Button>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                ))}
              </>
            ) : null}
            </section>
          </Card>
        )
      })}
    </div>
  )
}
