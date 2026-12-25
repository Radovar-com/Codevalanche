import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"
import type { translateCodevalancheStudio } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import type { DecisionCard } from "./codevalancheStudioDecisionsModel.ts"
import { codevalancheStudioUncheckedTitleKey } from "./codevalancheStudioEvidenceModel.ts"
import { describeCodevalancheStudioAgentFailure } from "./codevalancheStudioFailureMessage.ts"
import type { TeamRow, TeamRowSituation, TeamSection } from "./codevalancheStudioTeamModel.ts"

export const TEAM_SECTION_KEY: Readonly<Record<TeamSection, CodevalancheStudioLocaleKey>> = {
  decide: "studio.coordinator.team.decide", attention: "studio.coordinator.team.attention", working: "studio.coordinator.team.working",
  waiting: "studio.coordinator.team.waiting", check: "studio.coordinator.team.check", finished: "studio.coordinator.team.finished",
}

const STATE_KEY: Readonly<Record<TeamRowSituation, CodevalancheStudioLocaleKey>> = {
  asks: "studio.coordinator.team.asks",
  failed: "studio.coordinator.team.failed", stalled: "studio.coordinator.team.stalled", blocked: "studio.coordinator.band.queuedFailed",
  stopped_with_coordinator: "studio.coordinator.team.stoppedWithCoordinator",
  working: "studio.coordinator.team.working", stopping: "studio.run.retryStopping", stop_unconfirmed: "studio.coordinator.why.stopUnconfirmed", takeover_waits: "studio.coordinator.takeover.waits",
  taken_over: "studio.coordinator.takeover.taken", takeover_failed: "studio.coordinator.takeover.notStarted",
  queued: "studio.coordinator.dock.queued", waits_check: "studio.coordinator.band.queuedDependency", waits_merge: "studio.coordinator.band.queuedDelivery",
  waits_folder: "studio.coordinator.band.queuedFolder", limit: "studio.coordinator.dock.limit", paused: "studio.coordinator.pause.row", merge_waiting: "studio.coordinator.team.mergeWaiting",
  to_check: "studio.coordinator.dock.toCheck", check_failed: "studio.coordinator.evidence.failedTitle", rechecking: "studio.coordinator.team.rechecking",
  verified: "studio.coordinator.team.verified", merged: "studio.coordinator.team.merged", merged_unverified: "studio.coordinator.team.mergedUnverified", accepted: "studio.coordinator.team.accepted",
  finished: "studio.coordinator.team.unverified", stopped: "studio.coordinator.team.stopped",
}

const FAILURE_KEY = {
  app_closed_twice: "studio.coordinator.team.appClosedTwice", app_closed_long_turn: "studio.coordinator.team.appClosedLong", app_closed: "studio.coordinator.team.appClosed",
} as const

/** Why an agent failed, in the owner's words, when the engine knows it; the copy is named only when it was found on the disk. */
export function codevalancheStudioFailureText(error: ProjectsOverviewTask["nativeError"], t: typeof translateCodevalancheStudio): string | null {
  const key = error?.code && Object.hasOwn(FAILURE_KEY, error.code) ? FAILURE_KEY[error.code] : null
  return key ? [t(key), error?.copyThere ? t("studio.coordinator.team.copyThere") : null].filter(Boolean).join(" ") : null
}

/** Why this agent's work failed, whole; null when it did not fail or the engine does not know why. */
export function codevalancheStudioTaskFailureText(task: Pick<ProjectsOverviewTask, "nativeError">, t: typeof translateCodevalancheStudio): string | null {
  return codevalancheStudioFailureText(task.nativeError, t)
    ?? (task.nativeError?.outcome === "failed" ? describeCodevalancheStudioAgentFailure(task.nativeError.reason, t) : null)
}

/** What the owner is asked, in the request's own words; null when they are not read yet. */
function askedText(decision: DecisionCard | null, t: typeof translateCodevalancheStudio): string | null {
  if (!decision || decision.kind === "group") return null
  if (decision.kind === "question") return decision.question.questions[0]?.prompt?.trim() || null
  if (decision.kind === "coordinator_question") return decision.question.question?.trim() || null
  if (decision.kind === "approval") return "commandPreview" in decision.approval ? decision.approval.commandPreview?.trim() || null : null
  if (decision.need === "accept_or_send_back") return t(codevalancheStudioUncheckedTitleKey(decision.task.check))
  if (decision.need === "stopped_answering") return t("studio.decisions.stoppedAnswering")
  // Two agents in conflict meet in a place of the app's own, whose name is a code: the row names the other agent, as its card does.
  const merge = decision.task.merge
  if (merge?.reason === "conflict" && merge.conflictWith?.length) return t("studio.coordinator.merge.conflictTitleCopy", { target: merge.conflictWith.map(other => `“${other.title ?? ""}”`).join(", ") })
  return t("studio.coordinator.mergeCard.waitingTitle", { target: merge?.target ?? "main" })
}

/** The row's one line under its title: the state in words first, then only what is known. */
export function describeCodevalancheStudioTeamRow(row: TeamRow, t: typeof translateCodevalancheStudio, timeOf: (at: string) => string): string {
  const names = row.after.map(title => t("studio.coordinator.band.queuedName", { title })).join(", ")
  const key = row.state === "waits_folder" && !names ? "studio.coordinator.band.queuedFolderAnyone" : STATE_KEY[row.state]
  const steps = row.steps && (row.steps.added > 0
    ? t("studio.coordinator.team.stepsAdded", { done: row.steps.done, total: row.steps.total, count: row.steps.added })
    : t("studio.coordinator.team.steps", { done: row.steps.done, total: row.steps.total }))
  const more = [row.connection === "lost" ? t("studio.coordinator.team.connectionLost") : null, steps,
    row.action ? t("studio.coordinator.team.action", { text: row.action.text, time: timeOf(row.action.at) }) : null].filter(Boolean)
  const verifier = row.verifierOf ? t("studio.projectSettings.window.barVerifierFor", { agent: row.verifierOf }) : null
  // Its section already says "in progress": the line starts with what is known beyond that.
  if (row.state === "working" && (more.length || verifier)) return [verifier, ...more].filter(Boolean).join(" · ")
  // Nobody checks a verifier: "not verified" would say something is missing.
  if (row.state === "finished" && verifier) return [verifier, ...more].join(" · ")
  return [
    verifier,
    row.state === "asks" ? askedText(row.decision, t) ?? t(key) : t(key, { names }),
    (row.state === "verified" || row.state === "merged") && row.skippedTests ? t(row.skippedTests.key as CodevalancheStudioLocaleKey, row.skippedTests.values) : null,
    codevalancheStudioFailureText(row.failure, t),
    // One request at a time is drawn, the first; the number says that others wait behind it.
    row.state === "asks" && row.decisions > 1 ? t("studio.decisions.ofN", { index: 1, total: row.decisions }) : null,
    ...more,
  ].filter(Boolean).join(" · ")
}
