/**
 * A discard confirmation is a statement about ONE version of the repository.
 *
 * `CodevalancheStudioGitChangesPanel` used to keep only the paths (`:65`) and
 * then read `snapshot?.statusToken` from the LATEST render when the user
 * pressed the confirm button (`:415-418`). A refresh between the two — an
 * agent writing the file, an external editor, the panel's own reload — replaced
 * the snapshot without touching the open dialog, so the question the user
 * answered ("throw away these reviewed changes") authorized bytes they had
 * never seen. The server validates the token it is handed and cannot know it
 * was borrowed.
 *
 * So the confirmation captures workspace, root, token and paths TOGETHER when it
 * opens, and the confirm sends that captured tuple. Two independent guards
 * follow from it: a confirmation opened in another workspace is refused
 * outright, and a confirmation opened against another version of this workspace
 * is sent with the token the user reviewed, which the server refuses as stale
 * instead of obeying against current bytes.
 *
 * Deliberately dependency-free: the panel is the only caller, and this is the
 * part of it that has to be provable without a DOM.
 */

export type CodevalancheStudioGitDiscardPrompt = Readonly<{
  workspaceId: string
  repositoryRoot: string
  /** The repository version the user was looking at when the question opened. */
  statusToken: string
  paths: readonly string[]
}>

export type CodevalancheStudioGitDiscardHunkPrompt = CodevalancheStudioGitDiscardPrompt & Readonly<{
  path: string
  group: string
  hunkIndex: number
  hunkHeader: string
}>

export const CODEVALANCHE_STUDIO_GIT_DISCARD_REVIEW_CHANGED =
  "The workspace changed while the discard confirmation was open. Review the changes again before discarding them."

export function openCodevalancheStudioGitDiscardPrompt(input: {
  workspaceId: string | null
  repositoryRoot: string | undefined
  statusToken: string | null | undefined
  paths: readonly string[]
}): CodevalancheStudioGitDiscardPrompt | null {
  if (!input.workspaceId || !input.repositoryRoot || !input.statusToken || input.paths.length === 0) return null
  return { workspaceId: input.workspaceId, repositoryRoot: input.repositoryRoot, statusToken: input.statusToken, paths: [...input.paths] }
}

/**
 * Is this confirmation still a question about what is on screen?
 *
 * A `false` here is never treated as permission: it either invalidates the open
 * dialog or refuses the request.
 */
export function isCodevalancheStudioGitDiscardPromptCurrent(
  prompt: CodevalancheStudioGitDiscardPrompt | null,
  current: { workspaceId: string | null; repositoryRoot: string | undefined; statusToken: string | null | undefined },
): boolean {
  if (!prompt) return false
  return prompt.workspaceId === current.workspaceId && prompt.repositoryRoot === current.repositoryRoot && prompt.statusToken === current.statusToken
}

/**
 * The discard request, or `null` when the confirmation belongs to a different
 * workspace entirely — there is no version of that question this workspace may
 * answer.
 *
 * A confirmation from an older version of the SAME workspace still produces a
 * request, carrying the reviewed token, so the server's own stale-status
 * refusal is what stops it.
 */
export function buildCodevalancheStudioGitDiscardRequest(
  prompt: CodevalancheStudioGitDiscardPrompt | null,
  current: { workspaceId: string | null; repositoryRoot: string | undefined },
): Record<string, unknown> | null {
  if (!prompt || prompt.workspaceId !== current.workspaceId || prompt.repositoryRoot !== current.repositoryRoot) return null
  return {
    action: "discard",
    paths: [...prompt.paths],
    statusToken: prompt.statusToken,
    expectedRepositoryRoot: prompt.repositoryRoot,
    confirm: true,
  }
}

export function buildCodevalancheStudioGitDiscardHunkRequest(
  prompt: CodevalancheStudioGitDiscardHunkPrompt | null,
  current: { workspaceId: string | null; repositoryRoot: string | undefined },
): Record<string, unknown> | null {
  if (!prompt || prompt.workspaceId !== current.workspaceId || prompt.repositoryRoot !== current.repositoryRoot) return null
  return {
    action: "discard-hunk",
    path: prompt.path,
    group: prompt.group,
    hunkIndex: prompt.hunkIndex,
    hunkHeader: prompt.hunkHeader,
    statusToken: prompt.statusToken,
    expectedRepositoryRoot: prompt.repositoryRoot,
    confirm: true,
  }
}
