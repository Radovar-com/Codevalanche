import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
// Pure view-model for the run-plan HUD — the pill that floats above the composer
// while the agent works ("Running plan · 3 files changed +120 −45") and expands into
// the declared plan's step list. Every field is derived from REAL run state: the
// plan comes from the loop's plan_ready stream event (chat.plan), live diff counts
// from the polled running compare, and the finished state from the persisted run.
// No step progression is invented: while running, steps render as open circles
// (the loop declares steps, it does not report per-step completion); when the run
// completes, the executed plan renders as checked.

import type { StudioChatPlanState } from "../_state/studioReducer.ts"
import type {
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceCompareResult,
  CodevalancheWorkspaceRunningReview,
} from "../../../lib/codevalanche/workspace/workspaceSchemas.ts"
import { summarizeCompare } from "./changedFilesCardModel.ts"

type CodevalancheStudioRunPlanHudStep = {
  id: string
  title: string
  state: "pending" | "done"
}

export type CodevalancheStudioRunPlanHudView = {
  visible: boolean
  running: boolean
  tone: "running" | "done" | "warning" | "failed"
  /** Pill headline, e.g. "Running plan" / "Plan complete" / "Working". */
  headline: string
  /** "N files changed" — null when nothing changed yet. */
  fileSummary: string | null
  addedLineCount: number
  deletedLineCount: number
  /** The run's declared objective (plan summary); "" when no plan arrived. */
  objective: string
  steps: CodevalancheStudioRunPlanHudStep[]
  /** Step-count chip for the pill, e.g. "5 steps" — null without a plan. */
  stepCountLabel: string | null
}

export function buildCodevalancheStudioRunPlanHud(input: {
  isRunningAgent: boolean
  plan: StudioChatPlanState
  runningReviewCompare: CodevalancheWorkspaceRunningReview | null
  latestReviewCompare: CodevalancheWorkspaceCompareResult | null
  latestRun: CodevalancheWorkspaceAgentLoopRun | null
}): CodevalancheStudioRunPlanHudView {
  const planSteps = input.plan.steps
  const hasPlan = planSteps.length > 0
  const running = input.isRunningAgent

  // A run with NO declared plan used to show this pill anyway, with a
  // headline of literally "Working" and nothing else — the bare, uninformative
  // pill this HUD exists to avoid. A desktop-harness run's own plan (Claude
  // Code's TodoWrite, Codex's `plan` item) now renders inline in the
  // transcript instead (`codevalancheResponseTimelineModel.ts`'s "plan"
  // part), so there is nothing left for this floating pill to say without a
  // declared internal plan. `hasPlan` alone is therefore the visibility gate:
  // a real plan still floats here while it runs, a bare "Working" no longer
  // does.
  //
  // setLatestRun binds a streamed plan to the terminal run id. Without that
  // correlation, latestRun may still describe the preceding turn and cannot
  // prove that this plan completed.
  const visible = hasPlan
  const latestRunStatus = input.latestRun?.id === input.plan.planId
    ? input.latestRun.status
    : null
  const completed = latestRunStatus === "completed" ||
    latestRunStatus === "completed_with_warnings"
  const stopped = !running && hasPlan && !completed && latestRunStatus !== "failed"
  const tone: CodevalancheStudioRunPlanHudView["tone"] = running
    ? "running"
    : latestRunStatus === "failed"
      ? "failed"
      : latestRunStatus === "completed_with_warnings" || stopped
        ? "warning"
        : "done"

  // While running prefer the live compare; once finished, the canonical post-run
  // review diff is the truth (the live poll stops and resets).
  const compare = running
    ? input.runningReviewCompare
    : input.latestReviewCompare ?? input.runningReviewCompare
  const diff = summarizeCompare(compare)

  const stepState: CodevalancheStudioRunPlanHudStep["state"] = !running && completed ? "done" : "pending"
  const steps = planSteps.map((step) => ({ id: step.id, title: step.title, state: stepState }))

  return {
    visible,
    running,
    tone,
    headline: running
      ? hasPlan ? studioT("studio.runPlan.running") : studioT("studio.liveStatus.working")
      : tone === "failed"
        ? studioT("studio.runPlan.failed")
        : stopped
          ? studioT("studio.runPlan.stopped")
          : studioT("studio.runPlan.complete"),
    fileSummary: [
      diff.fileCount > 0 && studioT("studio.remaining.changedFiles.count", { count: diff.fileCount }),
      diff.partial > 0 && studioT("studio.diffStats.unknown", { count: diff.partial }),
    ].filter(Boolean).join(" · ") || null,
    addedLineCount: diff.addedLineCount,
    deletedLineCount: diff.deletedLineCount,
    objective: input.plan.summary,
    steps,
    stepCountLabel: hasPlan ? studioT("studio.steps.count", { count: planSteps.length }) : null,
  }
}
