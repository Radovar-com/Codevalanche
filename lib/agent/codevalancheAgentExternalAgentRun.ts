import type { CodevalancheAgentExternalRunSelection } from "./codevalancheAgentRunSelection.ts"
import type { CodevalancheAgentExternalAgentRunInput as KernelExternalAgentRunInput } from "./codevalancheAgentPlatformKernel.ts"
export type CodevalancheAgentExternalAgentRunInput = {
  projectsInput?: KernelExternalAgentRunInput["projectsInput"]
  executionContext?: KernelExternalAgentRunInput["executionContext"]
  workspaceRoot: string
  /** Byte-exact current turn as submitted by the user. */
  prompt: string
  displayPrompt?: string
  reasoningEffort?: KernelExternalAgentRunInput["reasoningEffort"]
  nativeParameter?: KernelExternalAgentRunInput["nativeParameter"]
  /** Trusted-channel attachment identity: IDs only, resolved server-side. */
  attachmentBatchId?: string
  attachmentIds?: string[]
} & CodevalancheAgentExternalRunSelection

export type CodevalancheAgentExternalAgentEmptiedFile = {
  readonly path: string
  /**
   * Why the pre-run bytes could not be put back:
   *
   *   - `unsaved_changes_before_run`: the file was already dirty when the
   *     turn started, so the copy in the index is not what the user had.
   *   - `never_committed`: the file was untracked, so no copy of it exists
   *     anywhere in git. A Codevalanche workspace is `git init`-only until
   *     something commits, so every file a model writes into a fresh
   *     workspace lands in this case.
   *   - `left_to_git`: git holds the content; a filter applies, or may.
   */
  readonly reason: "unsaved_changes_before_run" | "never_committed" | "left_to_git"
}

/**
 * What the desktop write-safety guard observed around one native turn
 * (`lib/desktop/codevalancheDesktopWorkspaceWriteSafety.ts`).
 *
 * `baselineCaptured` false means the guard could not read the workspace before
 * or after the turn: every list below is then empty because nothing was
 * observed, NOT because nothing happened, and no reader may report "no files
 * changed" from it.
 */
export type CodevalancheAgentExternalAgentWorkspaceWriteSafety = {
  readonly format: "codevalanche.external_agent.workspace_write_safety.v1"
  readonly baselineCaptured: boolean
  /**
   * True when the repository's HEAD moved during the turn: the run committed
   * its own work. `git diff HEAD` and `git status` are then both empty even
   * though the turn changed files, so no reader may report "no files changed".
   */
  readonly headMovedDuringRun: boolean
  /** Files the run created. A unified diff of tracked changes cannot show these. */
  readonly createdPaths: readonly string[]
  /**
   * Files the run REWROTE that were already on disk and UNTRACKED when the
   * turn started. A unified diff of tracked changes cannot show them either —
   * `git diff` and `git diff HEAD` both ignore an untracked path — and they
   * are not created (they were already there), not empty and not gone, so
   * before this list a rewritten page fell out of every check and the receipt
   * claimed the run wrote to no file. In a Codevalanche workspace, which is
   * `git init`-only until something commits, this is the shape of every file
   * a model writes: the second turn on the same page.
   */
  readonly rewrittenPaths: readonly string[]
  /** Files the run left empty that were put back from their pre-run content. */
  readonly restoredEmptiedPaths: readonly { readonly path: string; readonly restoredBytes: number }[]
  /** Files the run left empty whose pre-run content this process never held. */
  readonly unrestoredEmptiedPaths: readonly CodevalancheAgentExternalAgentEmptiedFile[]
  /**
   * Files the run DELETED that git holds no copy of: they were untracked when
   * the turn started, so nothing here can put them back. A deleted file leaves
   * no trace in `git diff` and none in the lists above either — the file is
   * simply gone from `git status`, which is how a run that removed the user's
   * page could be reported as having changed nothing.
   */
  readonly deletedPaths: readonly string[]
  /**
   * Files the run DELETED that git DOES hold a copy of: they were tracked when
   * the turn started, so `git restore` puts the recorded version back and the
   * sentence about them must not claim otherwise. Kept apart from
   * `deletedPaths` for that one reason — the two lists differ only in what the
   * user can be told to do next.
   */
  readonly deletedTrackedPaths: readonly string[]
  /**
   * Regions inside the workspace that git ignores and will not name file by
   * file: `git status` collapses an ignored directory to a single entry, so
   * nothing inside it was observed. Non-empty means no reader may say the run
   * wrote to no file in the PROJECT — only that it wrote to no file git
   * watches — and the paths here are what to name as unchecked.
   */
  readonly unobservedIgnoredPaths: readonly string[]
}

export type CodevalancheAgentExternalAgentCodexUsage = {
  input_tokens: number
  cached_input_tokens: number
  cache_write_input_tokens?: number
  output_tokens: number
  reasoning_output_tokens: number
}

export type CodevalancheAgentExternalAgentCodexUsageProjection = {
  format: "codevalanche.codex_cli.usage_projection.v1"
  providerSnapshotScope: "thread_cumulative"
  runScope: "turn"
} & (
  | {
      status: "exact"
      basis: "new_thread_snapshot" | "prior_checkpoint_delta"
      usage: CodevalancheAgentExternalAgentCodexUsage
    }
  | {
      status: "unavailable"
      basis:
        | "missing_prior_checkpoint"
        | "missing_prior_cache_write_checkpoint"
        | "invalid_provider_snapshot"
        | "invalid_prior_checkpoint"
        | "non_monotonic_snapshot"
      usage: null
    }
)

/**
 * Exact active-context snapshot from Codex app-server v0.145.0.
 *
 * `last.totalTokens` is the latest active context size; the sibling `total`
 * breakdown is cumulative session accounting and is intentionally excluded.
 * Absence is represented by `null`, including while a compaction-derived local
 * estimate cannot be distinguished from provider-reported usage on the wire.
 */
export type CodevalancheAgentExternalAgentCodexContextWindow = {
  format: "codevalanche.codex_app_server.context_window.v1"
  status: "exact"
  source: "thread_token_usage_last"
  /** Qualified Codevalanche selection, bound when the provider executes the turn. */
  selectedModelId: string
  /** Opaque provider-instance identity; never an account name or credential. */
  connectionId: string
  threadId: string
  turnId: string
  activeContextTokens: number
  modelContextWindowTokens: number | null
}
