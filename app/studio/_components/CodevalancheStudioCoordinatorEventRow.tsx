"use client"
import { useState, type ReactNode } from "react"
import { Info, Warning, Check, ErrorNotice, StatusPending, Clock, GitMerge, History, MessageSquare, Pencil, RotateCcw, RotateCw, StatusStopped, Trash2, User } from "@/components/ui/icons"
import { EventLine, type EventLineTone } from "@/components/ui/event-line"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"
import { readCodevalancheProjectsErrorMessageKey } from "@/lib/projects/codevalancheProjectsErrors"
import { codevalancheStudioIntentKey, runCodevalancheStudioIntent } from "./codevalancheStudioCoordinatorIntent.ts"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheStudioProjectsAgentMention } from "./CodevalancheStudioProjectsAgentMention.tsx"
import { CodevalancheStudioAgentTurnJournalRow } from "./CodevalancheStudioAgentTurnJournalRow.tsx"
import type { CodevalancheMissionsEvent, CodevalancheMissionsEventKey } from "./codevalancheStudioPeerMessagePresentation.ts"
import { codevalancheStudioFailureText } from "./codevalancheStudioTeamText.ts"
import { describeCodevalancheStudioAgentFailure } from "./codevalancheStudioFailureMessage.ts"
import { codevalancheStudioMissionsEventSentence } from "./codevalancheStudioMissionsEventSentence.ts"

import { codevalancheStudioMergeCard, type MergeCardAction } from "./codevalancheStudioMergeCardModel.ts"
import { CodevalancheStudioMergeCard } from "./CodevalancheStudioMergeCard.tsx"

const LOOK: Record<CodevalancheMissionsEventKey, { icon: ReactNode; tone: EventLineTone }> = {
  agentRemote: { icon: <GitMerge />, tone: "neutral" },
  agentFinished: { icon: <Check />, tone: "neutral" },
  agentFailed: { icon: <ErrorNotice />, tone: "danger" },
  agentStopped: { icon: <StatusStopped />, tone: "neutral" },
  agentWaiting: { icon: <StatusPending />, tone: "warning" },
  agentRestarted: { icon: <RotateCcw />, tone: "neutral" },
  agentNeedsYou: { icon: <StatusPending />, tone: "warning" },
  // n10 A2: news only; no progress after the nudge; an action that may have left the computer.
  agentLongStep: { icon: <Clock />, tone: "neutral" },
  agentPossiblyStuck: { icon: <Clock />, tone: "warning" },
  agentActionUnknown: { icon: <Warning />, tone: "warning" },
  ownerClosed: { icon: <Check />, tone: "success" },
  ownerReopened: { icon: <RotateCw />, tone: "neutral" },
  ownerRenamed: { icon: <Pencil />, tone: "neutral" },
  ownerDeleted: { icon: <Trash2 />, tone: "danger" },
  ownerWrote: { icon: <MessageSquare />, tone: "neutral" },
  toAgent: { icon: <MessageSquare />, tone: "neutral" },
  // n10 E1: the Coordinator waits on its plan's limit; the agents keep working.
  coordinatorPlanLimit: { icon: <Clock />, tone: "warning" },
  // n10 E1 T3: a late error from the agent's CLI; informational, the answer stands.
  agentLateDiagnostic: { icon: <Info />, tone: "neutral" },
  merged: { icon: <GitMerge />, tone: "merge" },
  mergeConflict: { icon: <GitMerge />, tone: "warning" },
  mergeWaiting: { icon: <Clock />, tone: "neutral" },
  mergeYours: { icon: <User />, tone: "neutral" },
  mergeResolving: { icon: <RotateCw />, tone: "neutral" },
  mergeFailed: { icon: <ErrorNotice />, tone: "danger" },
  // 1.1.69.2: files that look secret or too large held the merge; the owner undid one.
  mergeHeld: { icon: <Warning />, tone: "warning" },
  mergeUndone: { icon: <RotateCcw />, tone: "neutral" },
  // n10 S1: ready for the owner's Merge, waiting long, declined, changed after the check.
  mergeReady: { icon: <GitMerge />, tone: "warning" },
  mergeStuck: { icon: <Clock />, tone: "warning" },
  mergeDeclined: { icon: <RotateCcw />, tone: "neutral" },
  mergeStale: { icon: <Clock />, tone: "neutral" },
  // n10 D1: the Coordinator decides what to do with a check the app cannot run again; an agent left unverified.
  checkDecide: { icon: <StatusPending />, tone: "warning" },
  agentUnverified: { icon: <Clock />, tone: "neutral" },
  // n10-G2b: one file put back as it was before an agent's turn; its Undo is under the line.
  fileRestored: { icon: <History />, tone: "neutral" },
}

/** Placeholder the agent's live pill takes inside the translated sentence. */
const SLOT = "\u0000"

/**
 * A status Projects v2 wrote in the coordinator's chat, drawn as one event
 * line (SPEC-SINCRONIZARE S3/S5): the agent is a live pill inside the
 * sentence, in the reader's language, the time at the end.
 */
export function CodevalancheStudioCoordinatorEventRow(input: { event: CodevalancheMissionsEvent; createdAt?: string | null }) {
  const { t } = useCodevalancheStudioLocalization()
  const { event } = input, look = LOOK[event.key]
  const reason = useCodevalancheStudioFailedReason(event, input.createdAt)
  const merge = event.merge
  if (event.key === "mergeReady" && merge?.teamRevision) return <TeamReview conversationId={event.agentConversationId} revision={merge.teamRevision} />
  const sentence = codevalancheStudioMissionsEventSentence(event, SLOT, t)
  const [before, ...rest] = sentence.split(SLOT)
  const pill = <CodevalancheStudioProjectsAgentMention mark={false} conversationId={event.agentConversationId}>{event.agentTitle}</CodevalancheStudioProjectsAgentMention>
  const line = <EventLine data-testid="coordinator-event" data-chat-row={event.key === "fileRestored" && event.file?.undo ? undefined : "line"} data-event={event.key} icon={look.icon} tone={look.tone}
    className={event.key === "agentFailed" ? "[&_[data-slot=event-line-action]]:inline" : undefined}
    time={eventTime(input.createdAt, false)} timeLabel={eventTime(input.createdAt, true)}
    action={event.key === "agentFailed" ? <CodevalancheStudioRetryFailedAgent conversationId={event.agentConversationId} /> : null}>
    <bdi>{before}</bdi>{rest.length ? <>{pill}<bdi>{rest.join("")}</bdi></> : null}{reason ? <span data-testid="coordinator-event-reason">: <bdi>{reason}</bdi></span> : null}
  </EventLine>
  // The file put back is a turn of the journal: its Undo and Redo, as under an agent's turn.
  if (event.key === "fileRestored" && event.file?.undo) return <div data-chat-row="line">{line}<CodevalancheStudioFileRestoredUndo undo={event.file.undo} /></div>
  return line
}

/** N29: why the agent failed, while it still is; the line of a failure from before its latest turn does not take the new reason. */
function useCodevalancheStudioFailedReason(event: CodevalancheMissionsEvent, createdAt: string | null | undefined): string | null {
  const surface = useCodevalancheStudioCoordinator(), { t } = useCodevalancheStudioLocalization()
  if (event.key !== "agentFailed") return null
  const task = surface?.overview?.tasks?.find(item => item.conversationId === event.agentConversationId)
  const error = task?.nativeError
  // The app closed on it: said on the line of that failure, not on an earlier one's.
  const closed = codevalancheStudioFailureText(error ?? null, t)
  if (closed) return createdAt && typeof error?.atMs === "number" && Date.parse(createdAt) >= error.atMs ? closed : null
  if (error?.outcome !== "failed" || createdAt && task?.started?.atMs && Date.parse(createdAt) < task.started.atMs) return null
  return describeCodevalancheStudioAgentFailure(error.reason, t)
}

// Historical chat rows can never act on a newer review.
function TeamReview({ conversationId, revision }: { conversationId: string; revision: string }) {
  const surface = useCodevalancheStudioCoordinator(), { t } = useCodevalancheStudioLocalization()
  const [phase, setPhase] = useState<"idle" | "saving" | "failed">("idle")
  const task = surface?.overview?.tasks?.find(item => item.conversationId === conversationId)
  if (!surface || !task || task.merge?.state !== "ready" || task.merge.teamRevision !== revision) return null
  const spec = codevalancheStudioMergeCard(task)
  if (!spec) return null
  const act = async (action: MergeCardAction) => {
    if (phase === "saving") return
    setPhase("saving")
    try {
      await requestCodevalancheStudioProjectsAction(surface.workspaceId, { action: "task", taskAction: action.taskAction,
        assignmentId: task.assignmentId, expectedTaskRevision: task.assignmentRevision, note: revision, requestId: crypto.randomUUID() })
      setPhase("idle")
    } catch { setPhase("failed") } finally { surface.refresh() }
  }
  return <CodevalancheStudioMergeCard spec={spec} t={t as never} onAction={action => void act(action)}
    busy={phase === "saving"} failure={phase === "failed" ? t("studio.coordinator.band.failed") : null} testId="team-review" state="ready" />
}

function CodevalancheStudioFileRestoredUndo(input: { undo: string }) {
  const surface = useCodevalancheStudioCoordinator()
  if (!surface?.workspaceId) return null
  return <div data-testid="coordinator-event-file-undo" className="empty:hidden">
    <CodevalancheStudioAgentTurnJournalRow workspaceId={surface.workspaceId} runId={input.undo} compact />
  </div>
}

/**
 * "Try again" on the red line of an agent that failed (SPEC-SINCRONIZARE S5,
 * "Message to agent failed"): an agent the app could not start keeps the
 * messages it did not get; trying again reopens it, which delivers them, and
 * the engine tells the coordinator, as Reopen does. Shown only while it is still failed.
 */
function CodevalancheStudioRetryFailedAgent(input: { conversationId: string }) {
  const surface = useCodevalancheStudioCoordinator(), { t } = useCodevalancheStudioLocalization()
  const [retryPhase, setRetryPhase] = useState<"idle" | "reopening" | "failed" | "changed">("idle")
  const busy = retryPhase === "reopening"
  const task = surface?.overview?.tasks?.find(item => item.conversationId === input.conversationId)
  if (!surface || !task || task.nativeError?.outcome !== "failed") return null
  const retry = async () => {
    if (busy) return
    setRetryPhase("reopening")
    try {
      // B4: one atomic reopen (the engine tells the Coordinator); pressing again after a failure is the same intent.
      await runCodevalancheStudioIntent(codevalancheStudioIntentKey({ workspaceId: surface.workspaceId, assignmentId: task.assignmentId, revision: task.assignmentRevision, action: "reopen" }),
        requestId => requestCodevalancheStudioProjectsAction(surface.workspaceId, { action: "task", taskAction: "reopen", assignmentId: task.assignmentId,
          expectedTaskRevision: task.assignmentRevision, requestId }))
      surface.refresh()
      setRetryPhase("idle")
    } catch (failure) {
      setRetryPhase(readCodevalancheProjectsErrorMessageKey(failure) === "studio.projects.errors.changed" ? "changed" : "failed")
    }
  }
  return <>
    <Button type="button" variant="outline" size="xs" data-testid="coordinator-event-retry" aria-busy={busy || undefined} onClick={() => void retry()}>
      {t("studio.coordinator.band.reopen")}{busy ? "…" : null}
    </Button>
    {retryPhase === "failed" || retryPhase === "changed" ? <span role="alert" className="ms-2 text-[var(--cv-danger)]">{retryPhase === "changed" ? t("studio.projects.errors.changed") : t("studio.services.unknown")}</span> : null}
  </>
}

/** "21:12" (the mockup's event lines); another day adds the date. The hover has the full date. */
export function eventTime(createdAt: string | null | undefined, full: boolean): string | null {
  const at = createdAt ? new Date(createdAt) : null
  if (!at || Number.isNaN(at.getTime())) return null
  const locale = typeof document === "undefined" ? undefined : document.documentElement.lang || undefined
  const today = at.toDateString() === new Date().toDateString()
  return new Intl.DateTimeFormat(locale, full ? { dateStyle: "medium", timeStyle: "short" }
    : today ? { hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(at)
}
