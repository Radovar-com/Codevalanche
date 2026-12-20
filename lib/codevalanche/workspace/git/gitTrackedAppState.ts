import { runCodevalancheSterileGit } from "./codevalancheSterileGit.ts"
import type { CodevalancheGitStatusCacheKey } from "./gitStatusCache.ts"

export type CodevalancheTrackedAppStateWarning = {
  readonly code: "app_state_already_tracked"
  readonly cleanupCommand: string
}

const warning: CodevalancheTrackedAppStateWarning = Object.freeze({
  code: "app_state_already_tracked",
  cleanupCommand: "git rm -r --cached --ignore-unmatch -- .creator .creator-worktrees",
})
const cache = new Map<string, { key: string; value: Promise<CodevalancheTrackedAppStateWarning | null> }>()

/** Only the index determines this warning. Never alter tracked paths or history. */
export async function readCodevalancheTrackedAppStateWarning(
  repositoryPath: string,
  indexKey: CodevalancheGitStatusCacheKey,
  cacheable: boolean,
): Promise<CodevalancheTrackedAppStateWarning | null> {
  const key = JSON.stringify(indexKey)
  const previous = cache.get(repositoryPath)
  if (cacheable && previous?.key === key) return previous.value
  const value = (async () => {
    const result = await runCodevalancheSterileGit(["ls-files", "-z", "--", ".creator", ".creator-worktrees"], { cwd: repositoryPath })
    if (result.exitCode !== 0) throw new Error(`Unable to inspect tracked app state: ${result.stderr.trim()}`)
    return result.stdout.length > 0 ? warning : null
  })()
  if (cacheable) {
    cache.delete(repositoryPath)
    cache.set(repositoryPath, { key, value })
    if (cache.size > 256) cache.delete(cache.keys().next().value!)
    void value.catch(() => { if (cache.get(repositoryPath)?.value === value) cache.delete(repositoryPath) })
  }
  return value
}
