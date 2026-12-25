import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"

type Translate = (key: string, values?: Record<string, string | number>) => string

const KEYS: Record<string, string> = {
  waiting_dependency: "studio.coordinator.band.queuedDependency",
  waiting_delivery: "studio.coordinator.band.queuedDelivery",
  dependency_failed: "studio.coordinator.band.queuedFailed",
  // RV2b on r4b: another agent writes in the same folder (a folder without git, overlapping zones).
  shared_folder_writer: "studio.coordinator.band.queuedFolder",
}

/** N34: the state of the agents each reason is about; the others are not named. */
const STATES: Record<string, string> = { waiting_dependency: "waiting", waiting_delivery: "undelivered", dependency_failed: "failed" }

/** The agents `reason` is about, or all of them when their states are not sent (an older app). */
export function codevalancheStudioQueueConcerned(reason: string, after: NonNullable<ProjectsOverviewTask["after"]>) {
  const about = after.filter(item => item?.state === STATES[reason])
  return about.length ? about : after
}

/** The known reason a queued agent waits, or null (an unknown reason, or no agent named, reads as plainly queued). */
export function codevalancheStudioQueueReason(task: Pick<ProjectsOverviewTask, "queueReason" | "after" | "heldBy">): keyof typeof KEYS | null {
  const reason = task.queueReason
  if (!reason || !KEYS[reason]) return null
  if (reason === "shared_folder_writer") return reason
  return (task.after ?? []).some(item => typeof item?.title === "string" && item.title.trim()) ? reason : null
}

/**
 * n10 I1 (Maintainer's table, row 10): why a queued agent waits, naming the agents it waits for, e.g.
 * "Waiting for “Login page” to be verified". Falls back to the plain queued line.
 */
export function codevalancheStudioQueueText(task: Pick<ProjectsOverviewTask, "queueReason" | "after" | "heldBy">, t: Translate): string {
  const reason = codevalancheStudioQueueReason(task)
  if (!reason) return t("studio.coordinator.band.queued")
  const named = reason === "shared_folder_writer" ? task.heldBy ?? [] : codevalancheStudioQueueConcerned(reason, task.after ?? [])
  const names = named.map(item => item?.title?.trim()).filter((title): title is string => !!title)
    .map(title => t("studio.coordinator.band.queuedName", { title })).join(", ")
  if (reason === "shared_folder_writer" && !names) return t("studio.coordinator.band.queuedFolderAnyone")
  return t(KEYS[reason]!, { names })
}
