/**
 * Q47 — "New task" starts in the project the person is in.
 *
 * Measured on 0.2.7811 (25 Sep 2026): the owner selected a project in the
 * sidebar and clicked New task; the task opened on "Individual task" (the
 * Tasks home), not in that project. The sidebar's New task always opened the
 * Tasks home draft and never looked at the selected project
 * (`CodevalancheStudioConversationSidebar.tsx`, `handleStartNewTask`), while the
 * app menu's New chat and a project's own "+" did use it.
 *
 * The rule: when a PROJECT is selected (a workspace listed under Projects — not
 * the Tasks home and not an individual task's own workspace), New task opens a
 * new draft in that project. The composer's project choice stays open (the
 * draft is not opened `projectScoped`), so the person can still move it.
 * Otherwise New task opens the Tasks home draft, as before, or creates the
 * first individual task when there is no Tasks home yet.
 */
export type CodevalancheStudioNewTaskTarget =
  | { readonly kind: "project"; readonly workspaceId: string }
  | { readonly kind: "tasks_home"; readonly workspaceId: string }
  | { readonly kind: "create_individual_task" }

export function resolveCodevalancheStudioNewTaskTarget(input: {
  /** The project the sidebar shows as selected (a navigation in flight counts). */
  readonly selectedWorkspaceId: string | null | undefined
  /** The workspaces the sidebar lists under Projects. */
  readonly projectWorkspaceIds: readonly string[]
  readonly tasksHomeWorkspaceId: string | null | undefined
}): CodevalancheStudioNewTaskTarget {
  const selected = input.selectedWorkspaceId?.trim() || ""
  const tasksHome = input.tasksHomeWorkspaceId?.trim() || ""
  if (selected && selected !== tasksHome && input.projectWorkspaceIds.includes(selected)) {
    return { kind: "project", workspaceId: selected }
  }
  if (tasksHome) return { kind: "tasks_home", workspaceId: tasksHome }
  return { kind: "create_individual_task" }
}
