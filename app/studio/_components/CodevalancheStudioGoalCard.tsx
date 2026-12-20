"use client"

import { EmptyState } from "@/components/ui/screen-states"
import { formatCodevalancheDuration as formatSharedDuration } from "../../../lib/localization/codevalancheDisplayFormat.ts"
import { getCodevalancheTimePresentation } from "../../../lib/localization/codevalancheLocalePresentationRef.ts"
import { formatCodevalancheDateTime } from "../../../lib/localization/codevalancheTimeFormat.ts"

import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
// Lot G — G1 (UI-05b): the words a person reads here come from the Studio bundles (`studio.controls.*`).

import { Warning, CircleCheck as CheckCircle2, ErrorNotice, CirclePause, StatusStopped, Clock, ListChecks, Pause, Play, Square, Target } from "@/components/ui/icons"
import { useState, type ReactNode } from "react"

import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import {
  isCodevalancheGoalCompletionAttested,
  type CodevalancheGoalRecord,
} from "@/lib/agent/codevalancheAgentRuntimeContracts.ts"
import { PLATFORM_ICON_SM_CLASS } from "@/lib/ui/interaction-styles"

export function CodevalancheStudioGoalCard(input: {
  activeGoal: CodevalancheGoalRecord | null
  goals: readonly CodevalancheGoalRecord[]
  listVisible: boolean
  isRunningAgent?: boolean
  runningElapsedMs?: number
  nowMs?: number
  pendingAction?: "set" | "complete" | "pause" | "resume" | "stop" | null
  onCompleteActiveGoal?: () => Promise<boolean>
  onPauseActiveGoal?: () => void | Promise<void>
  onResumeActiveGoal?: () => void | Promise<void>
  onStopActiveGoal?: () => void | Promise<void>
}) {
  const { t: translate } = useCodevalancheStudioLocalization()
  const [emptyDismissed, setEmptyDismissed] = useState(false)
  const [completeConfirmOpen, setCompleteConfirmOpen] = useState(false)
  const visibleGoals = input.listVisible
    ? input.goals.slice(0, 6)
    : input.activeGoal
      ? [input.activeGoal]
      : []
  const machineEvidenceCount = input.activeGoal?.evidenceRefs?.length || 0
  if (visibleGoals.length === 0 && (!input.listVisible || emptyDismissed)) return null
  return (
    <>
      <section
        aria-label={translate(input.listVisible ? "studio.core.conversationGoals" : "studio.core.currentGoal")}
        className="rounded-[var(--ui-radius-lg)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] p-3 pb-6 -mb-3 text-[var(--cv-fg)]"
        data-testid="codevalanche-studio-goal-card"
      >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="flex size-[var(--cv-control-sm)] shrink-0 items-center justify-center rounded-md border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] text-[var(--cv-fg-muted)]">
          {input.listVisible ? <ListChecks className={PLATFORM_ICON_SM_CLASS} /> : <Target className={PLATFORM_ICON_SM_CLASS} />}
        </span>
        <span className="min-w-0 flex-auto text-platform-caption font-semibold">
          {studioT(input.listVisible ? "studio.controls.goal.headingList" : "studio.controls.goal.headingOne")}
        </span>
        {input.activeGoal ? (
          <>
            <span className="shrink-0 text-platform-caption leading-[1.5] tabular-nums text-[var(--cv-fg-muted)]">
              {formatGoalElapsedLabel(input.activeGoal, {
                isRunningAgent: Boolean(input.isRunningAgent),
                runningElapsedMs: input.runningElapsedMs || 0,
                nowMs: input.nowMs || Date.now(),
              })}
            </span>
            <GoalStatusIcon goal={input.activeGoal} />
            <GoalControls
              goal={input.activeGoal}
              pendingAction={input.pendingAction || null}
              onComplete={input.onCompleteActiveGoal ? () => setCompleteConfirmOpen(true) : undefined}
              onPause={input.onPauseActiveGoal}
              onResume={input.onResumeActiveGoal}
              onStop={input.onStopActiveGoal}
            />
          </>
        ) : null}
      </div>
      <div className="space-y-2">
        {visibleGoals.length === 0 ? (
          <EmptyState message={studioT("studio.core.noGoalsRecordedForThisConversation")} actionLabel={studioT("studio.core.close")} onAction={() => setEmptyDismissed(true)} />
        ) : visibleGoals.map((goal) => (
          <article
            key={goal.id}
            className="min-w-0 rounded-md border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2"
          >
            <div className="flex min-w-0 items-center gap-2">
              <GoalStatusIcon goal={goal} />
              <p className="min-w-0 flex-1 truncate text-platform-caption font-medium">
                {goal.objective}
              </p>
            </div>
            <p className="mt-1 line-clamp-2 text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]">
              {buildGoalProgressLine(goal)}
            </p>
          </article>
        ))}
      </div>
      </section>
      <ConfirmDialog
        open={completeConfirmOpen}
        onOpenChange={setCompleteConfirmOpen}
        title={studioT("studio.core.markThisGoalComplete")}
        objectName={input.activeGoal?.objective}
        description={(
          <>
            {studioT("studio.core.confirmThatTheObjectiveIsAchievedAndNoRequiredWorkRemainsCodevalancheWillRecordYourAuthenticatedAttestationInsteadOfInferringCompletionFromChatText")}
            <br />
            <span className="mt-2 block font-medium text-[var(--cv-fg-secondary)]">
              {input.activeGoal?.latestProgressSummary || studioT("studio.core.noEvidenceSummaryRecorded")} {machineEvidenceCount > 0
                ? studioT("studio.controls.goal.machineEvidence", { count: machineEvidenceCount })
                : studioT("studio.core.noMachineEvidenceRefsRecorded")}
            </span>
          </>
        )}
        confirmLabel={studioT("studio.controls.goal.markComplete")}
        pendingLabel={studioT("studio.controls.goal.markingComplete")}
        destructive={false}
        isPending={input.pendingAction === "complete"}
        onConfirm={() => {
          const completion = input.onCompleteActiveGoal?.()
          if (completion) void completion.then((completed) => {
            if (completed) setCompleteConfirmOpen(false)
          })
        }}
        testId="codevalanche-goal-complete-confirm"
      />
    </>
  )
}

function GoalControls(input: {
  goal: CodevalancheGoalRecord
  pendingAction: "set" | "complete" | "pause" | "resume" | "stop" | null
  onComplete?: () => void | Promise<void>
  onPause?: () => void | Promise<void>
  onResume?: () => void | Promise<void>
  onStop?: () => void | Promise<void>
}) {
  if (input.goal.status !== "active") return null
  const isPaused = input.goal.controlState === "paused" || input.goal.controlState === "stopped"
  const canStop = input.goal.controlState !== "stopped"
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1">
      <GoalControlButton
        label={studioT("studio.controls.goal.complete")}
        busy={input.pendingAction === "complete"}
        disabled={Boolean(input.pendingAction) || !input.onComplete}
        onClick={input.onComplete}
      >
        <CheckCircle2 className="size-[var(--cv-icon)]" />
      </GoalControlButton>
      {isPaused ? (
        <GoalControlButton
          label={studioT("studio.controls.goal.resume")}
          busy={input.pendingAction === "resume"}
          disabled={Boolean(input.pendingAction) || !input.onResume}
          onClick={input.onResume}
        >
          <Play className="size-[var(--cv-icon)]" />
        </GoalControlButton>
      ) : (
        <GoalControlButton
          label={studioT("studio.controls.goal.pause")}
          busy={input.pendingAction === "pause"}
          disabled={Boolean(input.pendingAction) || !input.onPause}
          onClick={input.onPause}
        >
          <Pause className="size-[var(--cv-icon)]" />
        </GoalControlButton>
      )}
      {canStop ? (
        <GoalControlButton
          label={studioT("studio.controls.goal.stop")}
          busy={input.pendingAction === "stop"}
          disabled={Boolean(input.pendingAction) || !input.onStop}
          onClick={input.onStop}
        >
          <Square className="size-[var(--cv-icon)]" />
        </GoalControlButton>
      ) : null}
    </div>
  )
}

function GoalControlButton(input: {
  label: string
  busy: boolean
  disabled: boolean
  onClick?: () => void | Promise<void>
  children: ReactNode
}) {
  return (
    <Button
      variant="unstyled"
      size="unstyled"
      type="button"
      aria-label={input.label}
      title={input.label}
      aria-busy={input.busy}
      disabled={input.disabled}
      onClick={input.onClick}
      className="inline-flex h-[var(--cv-control-sm)] shrink-0 items-center gap-1 rounded-md border border-[var(--cv-border-subtle)] px-2 text-platform-caption font-medium leading-[1.5] text-[var(--cv-fg-secondary)] ui-hover-surface disabled:opacity-50"
    >
      {input.children}
      {input.label}
    </Button>
  )
}

/**
 * The goal's state, carried entirely by one glyph.
 *
 * It used to be an uppercase pill sitting at the end of the row -- BLOCKED,
 * ACTIVE, COMPLETE:LEGACY -- which put a shouting badge in competition with
 * the objective it was labelling, and printed an internal token
 * (`complete:legacy`) at the user. The colour and the shape say the same
 * thing at a glance; `title` keeps the exact word one hover away, so nothing
 * that was readable is now unrecoverable.
 */
function resolveGoalStatusPresentation(goal: CodevalancheGoalRecord) {
  const controlState = goal.status === "active" ? goal.controlState : null
  if (goal.status === "complete") {
    return isCodevalancheGoalCompletionAttested(goal)
      ? { Icon: CheckCircle2, tone: "text-[var(--cv-success)]", label: studioT("studio.core.goalStatusComplete") }
      : { Icon: Warning, tone: "text-[var(--cv-warning)]", label: studioT("studio.core.goalStatusCompleteLegacy") }
  }
  if (goal.status === "blocked") {
    return { Icon: ErrorNotice, tone: "text-[var(--cv-danger)]", label: studioT("studio.core.goalStatusBlocked") }
  }
  if (controlState === "paused") {
    return { Icon: CirclePause, tone: "text-[var(--cv-warning)]", label: studioT("studio.core.goalStatusPaused") }
  }
  if (controlState === "stopped") {
    return { Icon: StatusStopped, tone: "text-[var(--cv-fg-muted)]", label: studioT("studio.core.goalStatusStopped") }
  }
  return { Icon: Clock, tone: "text-[var(--codevalanche-blue)]", label: studioT("studio.core.goalStatusActive") }
}

function GoalStatusIcon(input: { goal: CodevalancheGoalRecord }) {
  const { Icon, tone, label } = resolveGoalStatusPresentation(input.goal)
  return (
    <span className="inline-flex shrink-0 items-center" title={label} aria-label={label} role="img">
      <Icon className={`size-[var(--cv-icon)] shrink-0 ${tone}`} aria-hidden="true" />
    </span>
  )
}

function buildGoalProgressLine(goal: CodevalancheGoalRecord) {
  if (goal.status === "complete") {
    if (!isCodevalancheGoalCompletionAttested(goal)) {
      return studioT("studio.goal.progress.legacyClaim")
    }
    const count = goal.evidenceRefs?.length ?? 0
    if (count > 0) {
      return goal.completedAt
        ? studioT("studio.goal.progress.completedOnWithRefs", { date: formatGoalDate(goal.completedAt), count })
        : studioT("studio.goal.progress.completedWithRefs", { count })
    }
    return goal.completedAt
      ? studioT("studio.goal.progress.completedOnAttested", { date: formatGoalDate(goal.completedAt) })
      : studioT("studio.goal.progress.completedAttested")
  }
  if (goal.status === "blocked") {
    return goal.blockedReason || goal.latestProgressSummary || studioT("studio.goal.progress.blocked")
  }
  return goal.latestProgressSummary
    || (goal.runId ? studioT("studio.goal.progress.linkedToRun", { runId: goal.runId }) : studioT("studio.goal.progress.active"))
}

function formatGoalElapsedLabel(
  goal: CodevalancheGoalRecord,
  input: { isRunningAgent: boolean; runningElapsedMs: number; nowMs: number },
) {
  if (goal.status === "complete") return studioT("studio.core.goalStatusComplete")
  if (goal.status === "blocked") return studioT("studio.core.goalStatusBlocked")
  if (goal.controlState === "paused") return studioT("studio.core.goalStatusPaused")
  if (goal.controlState === "stopped") return studioT("studio.core.goalStatusStopped")
  const createdAtMs = Date.parse(goal.createdAt)
  const elapsedMs = input.isRunningAgent
    ? input.runningElapsedMs
    : Number.isNaN(createdAtMs)
      ? 0
      : Math.max(0, input.nowMs - createdAtMs)
  const label = input.isRunningAgent ? studioT("studio.componentCopy.goalRunning") : studioT("studio.componentCopy.goalActive")
  return `${label} ${formatSharedDuration(Number.isFinite(elapsedMs) ? elapsedMs : 0)}`
}

function formatGoalDate(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatCodevalancheDateTime(date, getCodevalancheTimePresentation(), { year: false })
}
