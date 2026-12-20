import fs from "node:fs/promises"
import path from "node:path"

import {
  runCodevalancheSterileGit,
  CodevalancheGitExternalFilterBlockedError,
  type CodevalancheSterileGitResult,
} from "./codevalancheSterileGit.ts"
import {
  CodevalancheGitStatusCache,
  type CodevalancheGitStatusCacheKey,
} from "./gitStatusCache.ts"
import {
  CodevalancheGitReadModelError,
  parseCodevalancheGitStatusPorcelainV2,
  type CodevalancheGitStatusReadModel,
} from "./gitStatusPorcelainV2.ts"

/**
 * The single door between a repository on disk and the status read model.
 *
 * Every Git invocation here goes through `runCodevalancheSterileGit`; nothing in
 * this module spawns a process itself. `status` and `rev-parse` are both on the
 * sterile door's allow-list, so this vertical needs no new subcommand.
 *
 * `-z` is not a preference. Without it a path containing a newline splits into
 * two records and the model silently reports a file that does not exist, so the
 * NUL framing is part of the correctness argument, not a performance choice.
 */
export const CODEVALANCHE_GIT_STATUS_ARGS: readonly string[] = Object.freeze([
  "status",
  "--porcelain=v2",
  "--branch",
  "-z",
  "--untracked-files=all",
])

/** Sentinel for "the repository has no index file yet" (freshly initialised). */
export const CODEVALANCHE_GIT_INDEX_ABSENT = -1

export type CodevalancheGitStatusCapture = {
  readonly model: CodevalancheGitStatusReadModel
  readonly key: CodevalancheGitStatusCacheKey
  readonly fromCache: boolean
  /**
   * False when the index moved underneath the status run. The model is still
   * the honest reading Git produced, but it is not safe to cache, and the
   * caller is told rather than left to assume.
   */
  readonly cacheable: boolean
}

/**
 * Injectable so the reader is unit-testable without a repository on disk. The
 * default binding is the sterile door and nothing else.
 */
export type CodevalancheGitCommandRunner = (
  args: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs?: number },
) => Promise<CodevalancheSterileGitResult>

export type CodevalancheGitIndexStat = {
  readonly mtimeMs: number
  readonly sizeBytes: number
}

export type CodevalancheGitStatusReadOptions = {
  readonly repositoryPath: string
  readonly cache?: CodevalancheGitStatusCache
  readonly timeoutMs?: number
  readonly runGit?: CodevalancheGitCommandRunner
  /** Injectable so the "index moved during the run" path is testable. */
  readonly statIndex?: (repositoryPath: string) => Promise<CodevalancheGitIndexStat>
}

export async function readCodevalancheGitStatus(
  options: CodevalancheGitStatusReadOptions,
): Promise<CodevalancheGitStatusCapture> {
  const runGit = options.runGit ?? defaultCodevalancheGitCommandRunner
  const statIndex = options.statIndex ?? ((repositoryPath: string) =>
    statCodevalancheGitIndex(repositoryPath, runGit, options.timeoutMs))
  const repositoryPath = options.repositoryPath

  // Read the index stat BEFORE the status run. Reading it only afterwards would
  // stamp a cache key that already describes a state the model never saw.
  const before = await statIndex(repositoryPath)

  const result = await runGit(CODEVALANCHE_GIT_STATUS_ARGS, {
    cwd: repositoryPath,
    timeoutMs: options.timeoutMs,
  })
  if (result.exitCode !== 0) {
    if (result.stderr.startsWith("codevalanche_git_external_filter_blocked:")) throw new CodevalancheGitExternalFilterBlockedError(result)
    throw new CodevalancheGitReadModelError(
      "status_command_failed",
      `git status exited ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim() || "no output"}`,
    )
  }

  const model = parseCodevalancheGitStatusPorcelainV2(result.stdout, { framing: "nul" })
  const after = await statIndex(repositoryPath)
  const cacheable = before.mtimeMs === after.mtimeMs && before.sizeBytes === after.sizeBytes

  const key: CodevalancheGitStatusCacheKey = {
    repositoryPath,
    headOid: model.branch.headOid,
    indexMtimeMs: after.mtimeMs,
    indexSizeBytes: after.sizeBytes,
  }
  if (cacheable) options.cache?.set(key, model)
  else options.cache?.invalidate(repositoryPath)

  return { model, key, fromCache: false, cacheable }
}

/**
 * Cache-first read. On a miss it falls through to `readCodevalancheGitStatus`.
 *
 * The key still costs one `rev-parse` plus one `stat`, which is the price of
 * not serving a model whose repository moved. A cache that skipped that check
 * would be fast and wrong.
 */
export async function readCodevalancheGitStatusCached(
  options: CodevalancheGitStatusReadOptions & { readonly cache: CodevalancheGitStatusCache },
): Promise<CodevalancheGitStatusCapture> {
  const runGit = options.runGit ?? defaultCodevalancheGitCommandRunner
  const statIndex = options.statIndex ?? ((repositoryPath: string) =>
    statCodevalancheGitIndex(repositoryPath, runGit, options.timeoutMs))

  const headOid = await readCodevalancheGitHeadOid(options.repositoryPath, runGit, options.timeoutMs)
  const stat = await statIndex(options.repositoryPath)
  const key: CodevalancheGitStatusCacheKey = {
    repositoryPath: options.repositoryPath,
    headOid,
    indexMtimeMs: stat.mtimeMs,
    indexSizeBytes: stat.sizeBytes,
  }
  const cached = options.cache.get(key)
  if (cached) return { model: cached, key, fromCache: true, cacheable: true }
  return readCodevalancheGitStatus(options)
}

export async function readCodevalancheGitHeadOid(
  repositoryPath: string,
  runGit: CodevalancheGitCommandRunner = defaultCodevalancheGitCommandRunner,
  timeoutMs?: number,
): Promise<string | null> {
  const result = await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], {
    cwd: repositoryPath,
    timeoutMs,
  })
  // An unborn HEAD exits 1 with empty output under `--quiet`; that is a state,
  // not a failure. Any other non-zero exit is a real failure and must not be
  // flattened into "no commits yet".
  const oid = result.stdout.trim()
  if (result.exitCode === 0) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) {
      throw new CodevalancheGitReadModelError("head_read_failed", `rev-parse HEAD returned ${JSON.stringify(oid)}`)
    }
    return oid
  }
  if (result.exitCode === 1 && oid === "") return null
  throw new CodevalancheGitReadModelError(
    "head_read_failed",
    `git rev-parse HEAD exited ${result.exitCode}: ${result.stderr.trim() || "no output"}`,
  )
}

export async function statCodevalancheGitIndex(
  repositoryPath: string,
  runGit: CodevalancheGitCommandRunner = defaultCodevalancheGitCommandRunner,
  timeoutMs?: number,
): Promise<CodevalancheGitIndexStat> {
  // `rev-parse --git-path index` is the only correct way to find the index of a
  // linked worktree; `<root>/.git/index` is wrong there and would key every
  // worktree of one repository onto the same file.
  const result = await runGit(["rev-parse", "--git-path", "index"], {
    cwd: repositoryPath,
    timeoutMs,
  })
  if (result.exitCode !== 0) {
    throw new CodevalancheGitReadModelError(
      "index_read_failed",
      `git rev-parse --git-path index exited ${result.exitCode}: ${result.stderr.trim() || "no output"}`,
    )
  }
  const reportedPath = result.stdout.trim()
  if (!reportedPath) {
    throw new CodevalancheGitReadModelError("index_read_failed", "git rev-parse --git-path index returned nothing")
  }
  // Git answers relative to the command's working directory, not to this
  // process's. Resolving against `process.cwd()` would stat a path in whatever
  // directory Node happens to be sitting in.
  const indexPath = path.resolve(repositoryPath, reportedPath)
  try {
    const stats = await fs.stat(/*turbopackIgnore: true*/ indexPath)
    return { mtimeMs: stats.mtimeMs, sizeBytes: stats.size }
  } catch {
    return { mtimeMs: CODEVALANCHE_GIT_INDEX_ABSENT, sizeBytes: CODEVALANCHE_GIT_INDEX_ABSENT }
  }
}

const defaultCodevalancheGitCommandRunner: CodevalancheGitCommandRunner = (args, options) =>
  runCodevalancheSterileGit([...args], {
    cwd: options.cwd,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
