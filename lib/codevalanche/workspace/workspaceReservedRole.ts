/**
 * Reserved workspaces — the ones Codevalanche created for itself.
 *
 * WHY THIS IS A PROPERTY OF THE WORKSPACE, NOT OF A CONVERSATION.
 *
 * The sidebar has to answer one question for every workspace: is this the
 * user's project, or is it Codevalanche's own storage for a task? Answering it
 * from the CONVERSATIONS inside the workspace made a single row able to
 * reclassify everything around it — one conversation carrying a projectless
 * binding removed a real 32-conversation project from Projects entirely and
 * moved every one of its chats under the Tasks rail (2026-09-03, D-2). The
 * evidence was per-conversation; the conclusion was workspace-wide; the two
 * never matched.
 *
 * So the answer lives on the workspace manifest, is written exactly once at
 * creation, and travels on the workspace summary. A conversation can no longer
 * make a claim about the workspace it happens to be sitting in — the API
 * refuses `projectlessTask` against a workspace that carries no reserved role,
 * which is what makes this a boundary rather than a convention.
 *
 * TWO ROLES, BECAUSE THERE ARE TWO KINDS OF APP-MANAGED TASK STORAGE:
 *
 *  - `tasks_home` — the single reserved "Tasks" workspace. The sidebar renders
 *    it as the Tasks section rather than as a project row, and new standalone
 *    tasks are homed against it.
 *  - `projectless_task` — one workspace per standalone task, created without a
 *    location prompt so a task's blast radius stays its own. See
 *    `workspaceProjectlessTaskBinding.ts` for why that isolation exists.
 *
 * Both are Codevalanche's own data in Codevalanche's own folder. Neither is a
 * project, and both must stay out of the Projects list.
 *
 * This module is CLIENT-SAFE by construction: pure decisions over plain values,
 * no `node:fs`, no store imports. The sidebar imports it directly.
 */

export const CODEVALANCHE_WORKSPACE_RESERVED_ROLES = ["tasks_home", "projectless_task"] as const

export type CodevalancheWorkspaceReservedRole = (typeof CODEVALANCHE_WORKSPACE_RESERVED_ROLES)[number]

/** The reserved Tasks workspace's name and slug. Display only — see below. */
export const CODEVALANCHE_RESERVED_TASKS_WORKSPACE_NAME = "Tasks"
export const CODEVALANCHE_RESERVED_TASKS_WORKSPACE_SLUG = "tasks"

export type CodevalancheReservedRoleWorkspaceFields = {
  readonly id: string
  readonly name: string
  readonly slug: string
  readonly createdAt: string
  readonly gitManagement?: "codevalanche" | "external_read_only"
  readonly reservedRole?: CodevalancheWorkspaceReservedRole | null
}

/**
 * A role read off a manifest written by an older build, or off the wire.
 * Anything that is not one of the two known roles is `null` — an unrecognised
 * value must degrade to "this is the user's project", because the failure that
 * matters is treating somebody's work as disposable app data.
 */
export function normalizeCodevalancheWorkspaceReservedRole(
  input: unknown,
): CodevalancheWorkspaceReservedRole | null {
  const value = typeof input === "string" ? input.trim() : ""
  return CODEVALANCHE_WORKSPACE_RESERVED_ROLES.find((role) => role === value) ?? null
}

/** True for any workspace Codevalanche created and owns for task storage. */
export function isCodevalancheReservedWorkspace(
  workspace: Pick<CodevalancheReservedRoleWorkspaceFields, "reservedRole">,
): boolean {
  return normalizeCodevalancheWorkspaceReservedRole(workspace.reservedRole) !== null
}

/**
 * The workspace lives under Codevalanche's own storage root.
 *
 * `gitManagement` records that at creation: a workspace adopted from a folder
 * the user chose is `external_read_only`, and one created without a `rootDir`
 * is `codevalanche`. A manifest written before that field existed carries
 * nothing, and is treated as the user's — again, the safe direction.
 */
export function isCodevalancheAppManagedWorkspace(
  workspace: Pick<CodevalancheReservedRoleWorkspaceFields, "gitManagement">,
): boolean {
  return workspace.gitManagement === "codevalanche"
}

/**
 * The legacy signature of the reserved Tasks workspace, for installs created
 * before the role was stamped on the manifest.
 *
 * NAME ALONE IS NEVER ENOUGH. A project the user called "Tasks" in a folder
 * they chose must not be swallowed by this, so the app-managed test comes
 * first: only a directory Codevalanche created for itself can carry the
 * reserved name into a migration. This is the ONE place a name is read, and it
 * exists solely so an existing profile keeps its Tasks section.
 */
export function matchesCodevalancheLegacyTasksHomeSignature(
  workspace: CodevalancheReservedRoleWorkspaceFields,
): boolean {
  if (!isCodevalancheAppManagedWorkspace(workspace)) return false
  return workspace.slug === CODEVALANCHE_RESERVED_TASKS_WORKSPACE_SLUG
    || workspace.name === CODEVALANCHE_RESERVED_TASKS_WORKSPACE_NAME
}

/**
 * Which of several reserved workspaces is THE one, when a bootstrap race left
 * more than one behind (2026-09-03, D-3: two "Tasks" workspaces 482 ms apart).
 *
 * Oldest wins, id breaking a tie, so the answer is the same on every machine
 * and every reload. The losers are NOT deleted and NOT hidden: they keep the
 * same reserved role, so the Tasks section covers them too and every
 * conversation inside them stays reachable. Only the "where does a new task go"
 * pointer is singular.
 */
export function resolveCanonicalCodevalancheReservedWorkspace<
  T extends Pick<CodevalancheReservedRoleWorkspaceFields, "id" | "createdAt">,
>(workspaces: readonly T[]): T | null {
  return workspaces.reduce<T | null>((canonical, candidate) => {
    if (!canonical) return candidate
    const order = candidate.createdAt.localeCompare(canonical.createdAt)
      || candidate.id.localeCompare(canonical.id)
    return order < 0 ? candidate : canonical
  }, null)
}
