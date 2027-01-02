import {
  isCodevalancheReservedWorkspace,
  matchesCodevalancheLegacyTasksHomeSignature,
  resolveCanonicalCodevalancheReservedWorkspace,
  type CodevalancheReservedRoleWorkspaceFields,
} from "../../../lib/codevalanche/workspace/workspaceReservedRole.ts"
import type { CodevalancheWorkspaceSummary } from "../../../lib/codevalanche/workspace/workspaceTypes.ts"

/**
 * Where an automation runs, as the Automations dialog offers it.
 *
 * Every automation belongs to one workspace root: its ledger, its runs and the
 * conversations its runs write all live there. The dialog used to list every
 * workspace that had a root, by its stored name, which on a real profile meant
 * "Task: New task (task)" once per individual task and "Tasks" twice (the two
 * reserved homes a first-run race left behind, 2026-09-03 D-3) — machine names
 * for Codevalanche's own storage, not places a person picks (Q37, 2026-09-25).
 *
 * The sidebar already answers this: projects are listed by name, and every
 * task — the reserved Tasks home and each individual task's own storage — sits
 * under one Tasks section. The dialog now offers the same shape: one "Tasks"
 * entry, which is the canonical Tasks home (oldest first, the same choice the
 * sidebar makes), followed by the projects. Two projects that share a name are
 * told apart by where they live.
 */

export type CodevalancheStudioAutomationScopeWorkspace = CodevalancheReservedRoleWorkspaceFields & {
  readonly rootDir?: string | null
}

export type CodevalancheStudioAutomationScopeOption = {
  /** The workspace whose root the automation is stored in and runs against. */
  readonly workspaceId: string
  readonly rootDir: string
  readonly kind: "tasks" | "project"
  /** The project's name; null for the Tasks entry, which the caller words. */
  readonly name: string | null
  /** Where a project lives, shown only when another project has its name. */
  readonly detail: string | null
  /** Its folder was moved, removed or replaced: nothing runs there, and its automations cannot be read or changed until it is found. */
  readonly folderMissing: boolean
}

function isTaskStorage(workspace: CodevalancheStudioAutomationScopeWorkspace): boolean {
  return isCodevalancheReservedWorkspace(workspace) || matchesCodevalancheLegacyTasksHomeSignature(workspace)
}

function isTasksHome(workspace: CodevalancheStudioAutomationScopeWorkspace): boolean {
  return workspace.reservedRole === "tasks_home" || matchesCodevalancheLegacyTasksHomeSignature(workspace)
}

/** The last two folders of a root, which is usually what tells two apart. */
function describeRootDir(rootDir: string): string {
  const parts = rootDir.split(/[\\/]+/u).filter(Boolean)
  return parts.slice(-2).join("/") || rootDir
}

export function buildCodevalancheStudioAutomationScopes(input: {
  readonly workspaces: readonly (CodevalancheStudioAutomationScopeWorkspace & Pick<CodevalancheWorkspaceSummary, "folderProblem">)[]
  /** The workspace open in the studio; a task opens on the Tasks entry. */
  readonly selectedWorkspaceId: string | null
}): {
  readonly options: readonly CodevalancheStudioAutomationScopeOption[]
  readonly defaultWorkspaceId: string | null
} {
  const local = input.workspaces.filter((workspace) => Boolean(workspace.rootDir?.trim()))
  const tasksHome = resolveCanonicalCodevalancheReservedWorkspace(local.filter(isTasksHome))
  const projects = local.filter((workspace) => !isTaskStorage(workspace))

  const nameCounts = new Map<string, number>()
  for (const project of projects) nameCounts.set(project.name, (nameCounts.get(project.name) ?? 0) + 1)
  const details = new Map<string, number>()
  const projectOptions = projects.map((project): CodevalancheStudioAutomationScopeOption => {
    const rootDir = project.rootDir as string
    const shared = (nameCounts.get(project.name) ?? 0) > 1
    const detail = shared ? describeRootDir(rootDir) : null
    if (detail) details.set(`${project.name}\u0000${detail}`, (details.get(`${project.name}\u0000${detail}`) ?? 0) + 1)
    return { workspaceId: project.id, rootDir, kind: "project", name: project.name, detail, folderMissing: !!project.folderProblem }
  }).map((option) => (
    // Two roots whose last two folders also match are told apart by the whole path.
    option.detail && (details.get(`${option.name}\u0000${option.detail}`) ?? 0) > 1
      ? { ...option, detail: option.rootDir }
      : option
  ))

  const options: CodevalancheStudioAutomationScopeOption[] = [
    ...(tasksHome?.rootDir
      ? [{ workspaceId: tasksHome.id, rootDir: tasksHome.rootDir, kind: "tasks" as const, name: null, detail: null, folderMissing: !!tasksHome.folderProblem }]
      : []),
    ...projectOptions,
  ]

  const selected = local.find((workspace) => workspace.id === input.selectedWorkspaceId) ?? null
  const usable = options.filter((option) => !option.folderMissing)
  const preferred = selected && isTaskStorage(selected) ? tasksHome?.id : selected?.id
  const defaultWorkspaceId = usable.find((option) => option.workspaceId === preferred)?.workspaceId ?? usable[0]?.workspaceId ?? null
  return { options, defaultWorkspaceId }
}
