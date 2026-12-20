import { CodevalancheProjectsClientError } from "../../../lib/projects/codevalancheProjectsErrors.ts"
import { translateCodevalancheStudio as t } from "../../../lib/localization/codevalancheStudioLocalization.ts"

/**
 * Plan fundație B1 (3 Dec 2026): why Close mission did not close. When some of
 * the mission's work has not stopped yet, the mission stays open and the owner
 * reads which work, by the names they know (agent titles; the Coordinator).
 */
export function describeCodevalancheMissionCloseFailure(error: unknown): string {
  if (error instanceof CodevalancheProjectsClientError && error.code === "projects_archive_unconfirmed" && error.stillRunning.length > 0) {
    const names = error.stillRunning.map(name => name === "coordinator" ? t("studio.coordinator.title") : name).join(", ")
    return t("studio.hub.project.coordinatorOffStillRunning", { names })
  }
  return t("studio.hub.project.coordinatorOffFailed")
}
