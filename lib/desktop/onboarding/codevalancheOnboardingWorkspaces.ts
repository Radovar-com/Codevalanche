/**
 * Which of the Studio's workspaces the walk may treat as the user's own.
 *
 * WHY THIS EXISTS (R3 F1, 25 Sep 2026). On a brand-new install the shell
 * creates the reserved "Tasks" workspace at first paint so the empty composer
 * has somewhere to run. The walk counted every workspace, so that one — made by
 * Codevalanche, for Codevalanche — read as "somebody already used this copy"
 * and vetoed the first run whenever it landed before the walk's own read. It
 * also read as "a project is open" whenever the shell had redirected into it,
 * so the Project slide ticked a folder the user never chose.
 *
 * Two questions, two answers:
 *
 *   - FOR THE FIRST-RUN DECISION only the reserved Tasks home is discounted.
 *     It is created on every install whether or not anyone has used it. A
 *     per-task workspace (`projectless_task`) is different: it exists because
 *     somebody sent a task, so it still counts as use.
 *   - FOR "IS A PROJECT OPEN" every app-owned workspace is discounted. Neither
 *     the Tasks home nor a per-task workspace is a folder the user picked.
 *
 * Pure and client-safe: the Gate, the walk's evidence reader and tests all call
 * it with plain objects off the workspaces route.
 */

import {
  CODEVALANCHE_RESERVED_TASKS_WORKSPACE_NAME,
  CODEVALANCHE_RESERVED_TASKS_WORKSPACE_SLUG,
  normalizeCodevalancheWorkspaceReservedRole,
} from "../../codevalanche/workspace/workspaceReservedRole.ts"

export type CodevalancheOnboardingWorkspaceFacts = {
  readonly reservedRole?: unknown
  readonly gitManagement?: unknown
  readonly slug?: unknown
  readonly name?: unknown
}

/**
 * The reserved Tasks home, by role or — for a profile created before the role
 * was stamped — by the legacy signature. The signature needs BOTH halves: a
 * folder Codevalanche created for itself AND the reserved name, so a user's
 * own project called "Tasks" is never discounted.
 */
function isCodevalancheOnboardingTasksHomeWorkspace(workspace: CodevalancheOnboardingWorkspaceFacts): boolean {
  if (normalizeCodevalancheWorkspaceReservedRole(workspace.reservedRole) === "tasks_home") return true
  return workspace.gitManagement === "codevalanche"
    && (workspace.slug === CODEVALANCHE_RESERVED_TASKS_WORKSPACE_SLUG
      || workspace.name === CODEVALANCHE_RESERVED_TASKS_WORKSPACE_NAME)
}

/** Any workspace Codevalanche created for its own task storage. Never a project. */
export function isCodevalancheOnboardingAppOwnedWorkspace(workspace: CodevalancheOnboardingWorkspaceFacts): boolean {
  return normalizeCodevalancheWorkspaceReservedRole(workspace.reservedRole) !== null
    || isCodevalancheOnboardingTasksHomeWorkspace(workspace)
}

/** The count the first-run decision reads: every workspace but the Tasks home. */
export function countCodevalancheOnboardingInstallWorkspaces(
  workspaces: readonly CodevalancheOnboardingWorkspaceFacts[],
): number {
  return workspaces.filter((workspace) => !isCodevalancheOnboardingTasksHomeWorkspace(workspace)).length
}
