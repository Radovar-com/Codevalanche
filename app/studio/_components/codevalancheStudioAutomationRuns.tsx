"use client"

import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { BlankSlate } from "@/components/ui/blank-slate"
import { Button } from "@/components/ui/button"
import { BusyIndicator, EmptyState, ErrorState, LoadingState } from "@/components/ui/screen-states"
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

export function automationRunTone({ outcome, admissionState, recoveryUnconfirmed }: CodevalancheDesktopAutomationRun): StatusTone {
  if (recoveryUnconfirmed) return "warning"
  if (outcome === "running" && admissionState === "pending") return "warning"
  return outcome === "success" ? "success" : outcome === "waiting_review" ? "warning"
    : outcome === "failed" ? "danger" : outcome === "running" ? "accent" : "neutral"
}

export function describeAutomationRunOutcome(run: CodevalancheDesktopAutomationRun): string {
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
export function describeAutomationModel(modelId: string, models: readonly CodevalancheChatModelOption[]): string {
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

type StudioT = ReturnType<typeof useCodevalancheStudioLocalization>["t"]
function describeStopDecision(verdict: CodevalancheDesktopAutomationRun["stopDecision"], studioT: StudioT) {
  if (!verdict) return null
  if (verdict.decision === "invalid") return studioT("studio.remaining.automation.stopInvalid")
  const key = verdict.decision === "stop"
    ? "studio.remaining.automation.stopDecided"
    : "studio.remaining.automation.continueDecided"
  return studioT(key, { reason: verdict.reason })
}

export type AutomationRetryError = { automationId: string; runId: string; message: string; detail: string | null }

/** What the automation watches and, when it found a change, the choice that waits for the person. */
export function AutomationReview({ item, busy, plain, onCancelRun, onRunNow }: {
  item: CodevalancheStudioAutomationListItem
  busy: boolean
  /** The instructions already stand beside it. */
  plain?: boolean
  onCancelRun: () => void
  onRunNow: (decision: { id: string; allow: boolean }) => void
}) {
  const { translator, t: studioT } = useCodevalancheStudioLocalization()
  const { automation, lastRun } = item
  if (!automation.watch) return null
  const presentation = { ...getCodevalancheTimePresentation(), locale: translator.locale, timeZone: resolveCodevalancheSystemTimeZone() }
  const bytes = (value: number) => formatCodevalancheBytes(value, { locale: translator.locale, fixedUnit: "byte" })
  const reviewId = automation.enabled && !item.running && automation.watch.pendingId
  const result = automation.watch.result
  return (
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
        {plain ? null : <p className="max-h-28 overflow-auto whitespace-pre-wrap break-words">{automation.instructions}</p>}
        {!busy ? (
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="secondary" data-testid="change-stop"
              onClick={onCancelRun}>
              {studioT("studio.decisions.stop")}
            </Button>
            <Button type="button" size="sm" variant="secondary" data-testid="change-decline"
              onClick={() => onRunNow({ id: reviewId, allow: false })}>
              {studioT("studio.runCard.elicitation.decline")}
            </Button>
            <Button type="button" size="sm" data-testid="change-approve"
              onClick={() => onRunNow({ id: reviewId, allow: true })}>
              {studioT("studio.runCard.approval.allowOnce")}
            </Button>
          </div>
        ) : null}
      </>
    ) : null}
  </div>
  )
}

/** What stands in the way of an automation right now, one line each. */
export function AutomationNotes({ item, nowMs }: { item: CodevalancheStudioAutomationListItem; nowMs: number }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const { automation, lastRun } = item
  const lastStopDecision = describeStopDecision(lastRun?.stopDecision, studioT)
  return <>
    {item.cooldownUntil ? (
      <p className="mt-1 text-platform-caption font-medium text-ds-neutral-900" data-testid={`automation-cooldown-${automation.id}`}>
        {codevalancheStudioAutomationCopy.cooldownActive(
          formatCodevalancheStudioAutomationRelativeTime(item.cooldownUntil, nowMs),
        )}
      </p>
    ) : null}
    {item.pendingRetry ? (
      <p className="mt-1 text-platform-caption font-medium text-ds-neutral-900" data-testid={`automation-pending-retry-${automation.id}`}>
        {automation.enabled
          ? codevalancheStudioAutomationCopy.retryWaiting(
            item.pendingRetry.attempt,
            formatCodevalancheStudioAutomationRelativeTime(item.pendingRetry.at, nowMs),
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
  </>
}

/** An automation's runs, newest first, with the attempts of one run together. */
export function AutomationRunHistory(input: {
  item: CodevalancheStudioAutomationListItem
  models: readonly CodevalancheChatModelOption[]
  runs: CodevalancheDesktopAutomationRun[]
  occurrences: readonly CodevalancheDesktopAutomationOccurrenceEntry[]
  /** The cap both history requests used; a list that reached it may have older entries. */
  limit?: number
  read?: CodevalancheStudioAutomationRead
  onRetryRead?: () => void
  /** Said when nothing ran yet. */
  emptyText?: string
  isRetryPending: (runId: string) => boolean
  retryErrors?: readonly AutomationRetryError[]
  onRetryRun: (run: CodevalancheDesktopAutomationRun, options: { useLatestDefinition: boolean }) => void
  onOpenRun: (run: CodevalancheDesktopAutomationRun) => void
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const { item } = input
  const { automation } = item
  const unconfirmed = item.running && item.recoveryUnconfirmed
  const history = buildCodevalancheStudioAutomationHistory({
    groups: groupRunsByRootRun(input.runs),
    occurrences: input.occurrences,
    runsTruncated: input.limit !== undefined && input.runs.length >= input.limit,
    occurrencesTruncated: input.limit !== undefined && input.occurrences.length >= input.limit,
  })
  // A retry can be refused after its run left the list.
  const strayErrors = input.retryErrors?.filter(error => error.automationId === automation.id
    && !history.some(group => group.kind === "runs" && group.attempts.some(run => run.runId === error.runId))) ?? []
  return <>
    {strayErrors.map(error => <CodevalancheStudioAutomationError key={error.runId} role="alert" message={error.message} detail={error.detail} className="text-ds-red" />)}
    {input.read?.phase === "failed" ? (
      <ErrorState testId="automation-history-error" retryLabel={studioT("studio.core.retry")} onRetry={() => input.onRetryRead?.()}
        message={<CodevalancheStudioAutomationError inline message={studioT("studio.remaining.automation.error.historyFailed")} detail={input.read.error} />} />
    ) : null}
    {history.length === 0 && input.read?.phase === "loading" ? (
      <LoadingState label={studioT("studio.core.loading")} rows={2} testId="automation-history-loading" />
    ) : history.length === 0 ? input.read?.phase === "failed" ? null : input.emptyText ? <EmptyState variant="inline" message={input.emptyText} />
      : <BlankSlate size="sm" title={studioT(uiEmptyStateCopy.noAutomationRunsYet)} /> : <div className="cv-auto-list">{history.map((group) => group.kind === "occurrence" ? (
      <div key={group.key} className="flex min-w-0 flex-wrap items-center gap-2 border-b border-[var(--cv-border-subtle)] py-2 last:border-b-0" data-testid={`automation-occurrence-${group.note.projectionId}`} data-disposition={group.note.disposition}>
        <StatusPill>
          {describeCodevalancheStudioAutomationOccurrenceNote(group.note, formatOccurrenceTime)}
        </StatusPill>
      </div>
    ) : (
      <div key={group.key} className="border-b border-[var(--cv-border-subtle)] py-1 last:border-b-0" data-testid={`automation-run-group-${group.rootRunId}`}>
        {group.attempts.map((run) => {
          const retryError = input.retryErrors?.find(error => error.automationId === automation.id && error.runId === run.runId)
          const uncertainRun = unconfirmed && run.runId === item.runningRunId
          const presentation = uncertainRun ? "warning" : automationRunTone(run)
          const stopDecision = describeStopDecision(run.stopDecision, studioT)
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
                {uncertainRun ? studioT("studio.services.unknown") : describeAutomationRunOutcome(run)}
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
                <span data-summary="" className={run.deliveryResolution
                  ? "min-w-0 basis-full break-words text-platform-caption text-ds-neutral-700"
                  : "min-w-0 flex-1 truncate text-platform-caption text-ds-neutral-500"}>
                  {run.deliveryResolution === "source_succeeded"
                    ? studioT("studio.remaining.automation.retrySourceSucceeded")
                    : run.deliveryResolution === "source_waiting_review"
                      ? studioT("studio.remaining.automation.retrySourceWaitingReview")
                      : hideCodevalancheAutomationDecisionLine(run.summary ?? "")}
                </span>
              ) : null}
              {canRetry && !item.running && input.isRetryPending(run.runId) ? (
                <span role="status" className="inline-flex items-center gap-1 text-platform-caption text-ds-neutral-700">
                  <BusyIndicator decorative size="sm" />{studioT("studio.core.loading")}
                </span>
              ) : canRetry && !item.running ? (
                <>
                  {run.definition ? <Button variant="unstyled" size="unstyled"
                    type="button"
                    className="rounded-cv-control text-platform-caption font-normal text-ds-neutral-700 underline-offset-2 hover:underline disabled:opacity-50"
                    data-testid={`automation-retry-${run.runId}`}
                    title={run.definition ? undefined : codevalancheStudioAutomationCopy.retryRefusal.captured_definition_unavailable}
                    onClick={() => input.onRetryRun(run, { useLatestDefinition: false })}
                  >
                    {studioT("studio.remaining.retry")}
                  </Button> : null}
                  <Button variant="unstyled" size="unstyled"
                    type="button"
                    className="rounded-cv-control text-platform-caption font-normal text-ds-neutral-700 underline-offset-2 hover:underline disabled:opacity-50"
                    data-testid={`automation-retry-latest-${run.runId}`}
                    onClick={() => input.onRetryRun(run, { useLatestDefinition: true })}
                  >
                    {studioT("studio.remaining.runLatestDefinition")}
                  </Button>
                </>
              ) : null}
              {run.conversationId && run.outcome !== "skipped" ? (
                <Button type="button" variant="unstyled" size="unstyled" className="rounded-cv-control text-platform-caption font-normal text-ds-neutral-700 underline-offset-2 hover:underline" onClick={() => input.onOpenRun(run)}>{studioT("studio.remaining.openThread")}</Button>
              ) : null}
              {retryError ? <CodevalancheStudioAutomationError compact role="alert" message={retryError.message}
                detail={retryError.detail} className="basis-full text-platform-caption text-ds-red" /> : null}
            </div>
          )
        })}
      </div>
    ))}</div>}
  </>
}
