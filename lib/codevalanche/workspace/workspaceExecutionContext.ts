/** Draft choices; filesystem materialization belongs to admitted conversation launch. */
export type CodevalancheComposerEnvironmentSelection =
  | { readonly kind: "existing-worktree"; readonly path: string }
  | { readonly kind: "new-worktree"; readonly branch: string; readonly startPoint: string }

export type CodevalancheComposerExecutionContext = {
  readonly additionalFolderPaths: readonly string[]
  readonly environment: CodevalancheComposerEnvironmentSelection | null
}

export function codevalancheExecutionPathKey(value: string): string {
  const path = value.trim().replace(/[\\/]+$/u, "")
  return /^(?:[A-Za-z]:|\\\\)/u.test(path) ? path.replace(/\//gu, "\\").toLowerCase() : path
}

export function normalizeCodevalancheAdditionalFolderPaths(paths: readonly string[], primaryPath?: string | null): string[] {
  const seen = new Set(primaryPath ? [codevalancheExecutionPathKey(primaryPath)] : [])
  return paths.map((path) => path.trim()).filter((path) => {
    if (!path) return false
    const key = codevalancheExecutionPathKey(path)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
