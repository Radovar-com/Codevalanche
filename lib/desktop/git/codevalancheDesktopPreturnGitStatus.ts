/**
 * WP-WORKSCAN / M-CODEX-01::CVX-008, criterion 2 (15 Oct 2026): ONE
 * `git status` per turn, shared by every pre-turn consumer.
 *
 * Two consumers read the workspace before a native turn can write it: the
 * write-safety guard (`codevalancheDesktopWorkspaceWriteSafety.ts`) and the
 * per-turn diff baseline (`_runtimeWorkspaceDiff.ts`). Each used to run its own
 * full status walk of the same repository, back to back -- on a large tree the
 * dominant cost of the whole preparation, paid twice for one answer.
 *
 * The two commands differed only in what they asked for on top of the common
 * part: the guard needs the ignored entries (`--ignored=matching`) to state the
 * regions it did not watch, the baseline does not. git answers both from the
 * same walk, so the shared reading is the guard's command and the baseline
 * drops the `!!` records -- what is left is exactly the baseline's old answer
 * (porcelain v1 paths are repository-relative whatever the cwd, so running it at
 * the repository root rather than the workspace changes nothing either). Each
 * consumer still translates repository-relative paths to its own workspace view
 * (`describeRepoRelativePrefix`).
 *
 * The shared reading is per turn and per repository root: it is created by the
 * pre-turn observation (`codevalancheDesktopPreturnWorkspaceObservation.ts`)
 * and dies with it. It is only ever a "before" reading: the guard's reading
 * AFTER the turn is its own, fresh status.
 *
 * No imports: both a lib and an app module consume this.
 */

/** The single status every pre-turn consumer reads (porcelain v1, NUL-terminated). */
export const CODEVALANCHE_PRETURN_GIT_STATUS_ARGS: readonly string[] = Object.freeze([
  "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching",
])

export type CodevalanchePreturnGitStatusResult = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** The turn's one status, keyed by repository root. */
export type CodevalanchePreturnSharedGitStatus = {
  /**
   * The status of `repositoryRoot` for this turn: the first consumer's `run`
   * starts it, every later consumer of the same root receives the same answer.
   */
  read(repositoryRoot: string, run: () => Promise<CodevalanchePreturnGitStatusResult>): Promise<CodevalanchePreturnGitStatusResult>
  /** How many status processes this turn actually started (one per repository root). */
  readonly started: number
}

/**
 * What the pre-turn observation hands each consumer's `begin`.
 *
 * Both fields are optional so a direct caller (tests, any route that opens one
 * consumer on its own) keeps the old behaviour: its own status, no signal.
 */
export type CodevalanchePreturnInventoryContext = {
  /**
   * Aborts when the observation window closes or the run is stopped. A
   * consumer passes it to every process it starts before the turn, so an
   * abandoned inventory is killed instead of finishing for nobody.
   */
  readonly signal?: AbortSignal
  readonly sharedStatus?: CodevalanchePreturnSharedGitStatus
}

export function createCodevalanchePreturnSharedGitStatus(): CodevalanchePreturnSharedGitStatus {
  const reads = new Map<string, Promise<CodevalanchePreturnGitStatusResult>>()
  let started = 0
  return {
    read(repositoryRoot, run) {
      const key = normalizeRepositoryRootKey(repositoryRoot)
      let pending = reads.get(key)
      if (!pending) {
        started += 1
        pending = Promise.resolve().then(run)
        reads.set(key, pending)
      }
      return pending
    },
    get started() { return started },
  }
}

/** One consumer's pre-turn status: the turn's shared one when it has one, else its own. */
export function readCodevalanchePreturnGitStatus(
  context: CodevalanchePreturnInventoryContext | undefined,
  repositoryRoot: string,
  run: () => Promise<CodevalanchePreturnGitStatusResult>,
): Promise<CodevalanchePreturnGitStatusResult> {
  return context?.sharedStatus ? context.sharedStatus.read(repositoryRoot, run) : run()
}

/**
 * `git rev-parse --show-toplevel` answers the same spelling to both consumers;
 * the key still folds separators, a trailing slash and (on Windows) case, so a
 * caller that resolved the root another way cannot silently start a second walk.
 */
function normalizeRepositoryRootKey(repositoryRoot: string): string {
  const slashed = repositoryRoot.trim().replace(/\\/gu, "/").replace(/\/+$/u, "")
  return process.platform === "win32" ? slashed.toLowerCase() : slashed
}
