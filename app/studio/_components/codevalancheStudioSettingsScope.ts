/**
 * Settings is an APPLICATION dialog, not a project one.
 *
 * Everything it edits — providers, updates, appearance, keyboard, localization,
 * power, computer use, automations, profile — is application state stored once
 * per install. Exactly three fields are workspace-shaped, and all three live in
 * About: the current project's display name, its root, and Safe Reset's
 * optional offer to remove that root.
 *
 * So the binding this resolves is NULLABLE, and the dialog mounts whether or
 * not it resolves to anything. The shell used to mount Settings only when it
 * could name a workspace, which meant that on a first run — no projects at all
 * — the gear and every "Connect an agent" button opened nothing at all. The
 * user with no project is exactly the user who most needs the providers
 * screen, and they were the one person who could not reach it.
 *
 * The order below is a display preference, not a requirement: the open project
 * first, then whatever the start rail is about, then any project at all. When
 * none of those exist the answer is `null`, and About simply has no project row
 * to show — which is the truth, not a failure.
 */
export type CodevalancheStudioSettingsScopeWorkspace = {
  id: string
  name: string
  rootDir?: string | null
}

export type CodevalancheStudioSettingsScope = {
  /** `null` on a first run: Settings still opens, About just names no project. */
  workspaceId: string | null
  workspaceName: string | null
  workspaceRoot: string | null
}

/**
 * The workspace About names, or `null`. Generic so the shell keeps its own
 * richer summary type (and its `projectContextId`) instead of being narrowed
 * to the three fields Settings actually reads.
 */
export function resolveCodevalancheStudioSettingsWorkspace<
  T extends CodevalancheStudioSettingsScopeWorkspace,
>(input: {
  selectedWorkspace?: T | null
  startRailWorkspace?: T | null
  workspaces?: readonly T[] | null
}): T | null {
  return input.selectedWorkspace
    ?? input.startRailWorkspace
    ?? (Array.isArray(input.workspaces) ? input.workspaces[0] : undefined)
    ?? null
}

/** The three nullable fields the Settings panel reads, and nothing else. */
export function resolveCodevalancheStudioSettingsScope(
  workspace: CodevalancheStudioSettingsScopeWorkspace | null | undefined,
): CodevalancheStudioSettingsScope {
  if (!workspace) {
    return { workspaceId: null, workspaceName: null, workspaceRoot: null }
  }
  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    workspaceRoot: workspace.rootDir ?? null,
  }
}
