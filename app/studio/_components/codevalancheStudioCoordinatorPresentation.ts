import type { ProjectsCoordinatorSummary } from "../../../lib/projects/codevalancheProjectsCoordinatorSummary.ts"

export function coordinatorGoalDone(summary: ProjectsCoordinatorSummary | null) {
  const counts = summary?.counts
  return summary?.lifecycle === "active" && !!summary.goal && !summary.working && !!counts?.total && !counts.working && !counts.queued && !summary.waitingCount
    && counts.verified !== null && counts.notVerified !== null
    && counts.verified + counts.notVerified + (counts.accepted ?? 0) === counts.total
}
export const coordinatorTaskTone = (state: string) => state === "verified" ? "text-[var(--cv-success)]"
  : ["waiting_on_you", "done_not_verified"].includes(state) ? "text-[var(--cv-warning)]"
    : ["working", "checking", "rechecking", "reopened"].includes(state) ? "text-[var(--codevalanche-brand-accent-blue)]"
      : state === "error_retrying" ? "text-[var(--cv-danger)]" : "text-[var(--cv-fg-muted)]"
