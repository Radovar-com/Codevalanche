import { normalizeCodevalancheComposerExecutionContext } from "../codevalanche/workspace/workspaceExecutionContextSchema.ts"
import type { ConversationHandoffDelivery } from "./codevalancheConversationHandoffDelivery.ts"
import type { CodevalancheNativeFinalAnswer } from "./codevalancheAgentRunAnswerText.ts"
import { normalizeCodevalancheAgentExternalRunSelection, type CodevalancheAgentExternalRunSelection } from "./codevalancheAgentRunSelection.ts"
import {
  CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY,
  type CodevalancheAgentExternalAgentRunInput as KernelExternalAgentRunInput,
  type CodevalancheAgentProviderRequest,
} from "./codevalancheAgentPlatformKernel.ts"
import type {
  CodevalancheAgentProviderExecutor,
} from "./codevalancheAgentRunOwner.ts"
import {
  normalizeExternalAgentAttachmentIdentity,
} from "./codevalancheAgentProviderInputNormalization.ts"
import { buildSyntheticDiffArtifact } from "./codevalancheAgentExternalAgentRunHelpers.ts"
import type { CodevalancheAgentExternalAgentCapabilityManifest } from "./codevalancheAgentExternalAgentIdentity.ts"
export type { CodevalancheAgentExternalAgentCapabilityManifest } from "./codevalancheAgentExternalAgentIdentity.ts"
import type { CodevalancheAgentContextOccupancyReport } from "./codevalancheAgentContextOccupancy.ts"
import type { CodevalancheNativePermission } from "../ai/codevalancheNativePermission.ts"
import { normalizeCodevalancheProjectsInputMetadata } from "../projects/codevalancheProjectsInputMarker.ts"

export { CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY }
export {
  appendExternalAgentDiagnosticTail,
  redactExternalAgentDiagnosticText,
  redactExternalAgentText,
} from "./codevalancheAgentExternalAgentRunHelpers.ts"
export type CodevalancheAgentExternalAgentDiffArtifact = {
  artifactId: string
  format: "unified_diff"
  content: string
  /** Changed untracked paths whose git sections exceeded the per-read bound. */
  omittedCreatedPaths?: string[]
  /**
   * The created-file sections in `content` were NOT filtered against a complete
   * per-run baseline, so some of them may be files that were already on disk
   * and untracked before this turn rather than files this turn wrote.
   *
   * Set only when the baseline had to stop reading the untracked half of a very
   * large workspace (`CODEVALANCHE_DESKTOP_BASELINE_MAX_UNTRACKED_*`). Absent is
   * the normal case and means the list is this turn's own work. The card still
   * renders — hiding it would trade a slightly wide list for no list at all —
   * and the undo preimage refuses to record an operation while this is set.
   */
  createdFilesUnfiltered?: boolean
  /** The post-turn workspace read failed; the answer is still retained. */
  unavailable?: boolean
}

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

type CodevalancheAgentExternalAgentRawRunInput = Partial<CodevalancheAgentExternalAgentRunInput> & {
  prompt?: string
}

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

/**
 * What one native turn must hand the undo history so its card can be undone.
 *
 * WHY IT TRAVELS. Undo (H44) inverts a TYPED operation: it reads
 * `.codevalanche/operation-history.json`, whose entries carry the bytes that
 * were there before and the exact bytes that must still be there now. Only
 * `apply_operations` ever wrote one, so a native harness turn — which writes the
 * workspace itself — left nothing to invert: the plan answered `mode: "none"`
 * and the Undo button fell back to restoring a whole-workspace snapshot.
 *
 * The pre-turn bytes exist in exactly one place and for exactly one moment: the
 * per-run diff baseline, taken before the child is spawned. Nothing downstream
 * can recover them — a unified diff is a rendering, not a source — so they ride
 * out with the diff that names the same paths. This is not a second undo
 * authority: `recordWorkspaceOperationHistory` stays the one writer and
 * `undoReviewedCodevalancheWorkspaceOperationWithPreimage` stays the one
 * inverter; this is the missing input they never received.
 */
type CodevalancheAgentExternalAgentUndoPreimageFile = {
  /** Repository-relative, spelled exactly as the diff section names it. */
  readonly path: string
  /** The bytes before the turn, or null when the path did not exist. */
  readonly previousContent: string | null
  /** sha256 of the bytes after the turn, or "absent" when the turn removed it. */
  readonly contentSha256: string
}

export type CodevalancheAgentExternalAgentUndoPreimage = {
  readonly format: "codevalanche.external_agent.undo_preimage.v1"
  /**
   * Paths the turn changed whose pre-turn bytes this process could not hold
   * (binary, or past the retention bound). They are named rather than dropped:
   * an undo that silently covered only part of a turn would be worse than one
   * that refuses, and the reader records no operation at all when this is
   * non-empty.
   */
  readonly unrecoverablePaths: readonly string[]
  readonly files: readonly CodevalancheAgentExternalAgentUndoPreimageFile[]
}

export type CodevalancheAgentExternalAgentRunOutput = {
  /** Bound by the server router only after the native prompt was accepted. */
  conversationHandoffDelivery?: ConversationHandoffDelivery
  worktreePath: string
  exitCode: number
  diffArtifact: CodevalancheAgentExternalAgentDiffArtifact
  evidenceCount: number
  providerSession?: {
    harnessId: string
    sessionId: string
    correlationId: string
  }
  assistantMessage?: string
  /** Complete progress and answer text retained separately from a proven final. */
  assistantTranscript?: string
  nativeFinalAnswer?: CodevalancheNativeFinalAnswer
  capabilityManifest?: CodevalancheAgentExternalAgentCapabilityManifest
  /**
   * What the desktop write-safety guard observed around a native turn that
   * writes the workspace directly (`codevalancheDesktopWorkspaceWriteSafety.ts`):
   * whether the run's changes were seen end-to-end, the untracked files the
   * unified diff cannot show, and any file the run left empty that was put
   * back from its pre-run content. Absent on providers that do not wire it.
   */
  workspaceWriteSafety?: CodevalancheAgentExternalAgentWorkspaceWriteSafety
  /**
   * The pre-turn bytes of the paths this turn changed, so the changed-files
   * card's Undo has a typed operation to invert. Absent on providers that do
   * not open a per-run diff session, and absent when the baseline could not be
   * read — in both cases the product behaves exactly as it did before.
   */
  undoPreimage?: CodevalancheAgentExternalAgentUndoPreimage
  /**
   * Provider-reported retained-context occupancy for the turn, in the neutral
   * shape the context meter reads (`codevalancheAgentContextOccupancy.ts`). Absent
   * whenever the wire did not report exact retained-context evidence.
   */
  contextOccupancy?: CodevalancheAgentContextOccupancyReport
  codex?: CodevalancheAgentExternalAgentCodexRunMetadata
  workspaceMutationAudit?: {
    /**
     * The record's dispatch identity. `native_full` covers permission mode
     * "full" on the native families; `direct_workspace` covers their
     * write-capable non-Full modes (Claude/grok edit/auto, Codex edit). The
     * artifactId prefix is paired with the format ("native-full:" /
     * "direct-workspace:") and consumers cross-check the pair.
     */
    format:
      | "codevalanche.native_full.mutation_audit.v1"
      | "codevalanche.direct_workspace.mutation_audit.v1"
      | "codevalanche.native_workspace_observation.v1"
    artifactId: string
    /** Server-owned workspace binding; required and checked for the new native observation format. */
    workspaceId?: string
    /** Exact validated native permission contract used for this invocation. */
    executionMode?: CodevalancheNativePermission
    diffSha256: string | null
    changedPaths: string[]
    status: "captured" | "no_changes"
    unifiedDiffPreview?: string
    unifiedDiffPreviewSha256?: string
    previewTruncated?: boolean
    addedLineCount?: number
    deletedLineCount?: number
    overlap?:
      | {
          concurrent: true
          peerRunIds: string[]
          peerRunIdTotal: number
          peerRunIdReturned: number
          peerRunIdsTruncated: boolean
          attribution: "workspace_observed_not_exclusive"
        }
      | {
          concurrent: "possible"
          peerRunIds: []
          peerRunIdTotal: 0
          peerRunIdReturned: 0
          peerRunIdsTruncated: false
          attribution: "workspace_observed_not_exclusive"
        }
  }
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

type CodevalancheAgentExternalAgentCodexRunMetadata = {
  format: "codevalanche.codex_cli.run_telemetry.v1"
  runtime?: "app-server"
  threadId: string | null
  usage: CodevalancheAgentExternalAgentCodexUsage | null
  usageProjection: CodevalancheAgentExternalAgentCodexUsageProjection | null
  contextWindow?: CodevalancheAgentExternalAgentCodexContextWindow | null
  /**
   * W4-F3: what this turn cost, published only where the answer is knowable.
   *
   * `local_engine` is the one route where it is: a turn served by the engine on
   * this machine calls no metered API, so the price is exactly zero and
   * `costBasis` says why. The cloud routes leave both absent — this provider
   * has never published a price for them, and a null "cost" would read as a
   * measurement rather than as the silence it is.
   */
  totalCostUsd?: number
  costBasis?: "local_engine"
  eventCounts: Record<string, number>
  itemCounts: Record<string, number>
  capabilityManifest: unknown
  /**
   * Opaque, single-use handle over the Codevalanche-side persistence registry. The
   * post-apply path redeems it for the identity the run was verified under;
   * the value itself carries nothing, so a tampered handle yields a refusal
   * and a restart loses continuity instead of writing an unbound record.
   */
  threadPersistProof?: string | null
}

export type CodevalancheAgentExternalAgentChildProcessLike = {
  stopOwned?: () => Promise<boolean>
  waitOwnedClosed?: () => Promise<boolean>
  pid?: number
  stdout?: {
    on(event: "data", handler: (chunk: unknown) => void): void
  }
  stderr?: {
    on(event: "data", handler: (chunk: unknown) => void): void
  }
  on(event: "error", handler: (error: unknown) => void): void
  on(event: "exit" | "close", handler: (code: number | null) => void): void
  kill?(signal?: NodeJS.Signals | number | string): boolean | void
}

export function buildCodevalancheAgentExternalAgentRunSerializedRequest(
  providerId: string,
  input: CodevalancheAgentExternalAgentRunInput,
): CodevalancheAgentProviderRequest {
  const attachmentIdentity = normalizeExternalAgentAttachmentIdentity(input)
  const kernelInput: KernelExternalAgentRunInput = {
    prompt: input.prompt,
    ...(typeof input.displayPrompt === "string" ? { displayPrompt: input.displayPrompt } : {}),
    workspaceRoot: input.workspaceRoot,
    ...normalizeCodevalancheAgentExternalRunSelection(input),
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(input.nativeParameter ? { nativeParameter: { ...input.nativeParameter } } : {}),
    ...(input.executionContext ? { executionContext: structuredClone(input.executionContext) } : {}),
    ...normalizeCodevalancheProjectsInputMetadata(input),
    ...(attachmentIdentity.attachmentBatchId
      ? { attachmentBatchId: attachmentIdentity.attachmentBatchId }
      : {}),
    ...(attachmentIdentity.attachmentIds.length > 0
      ? { attachmentIds: attachmentIdentity.attachmentIds }
      : {}),
  }
  return {
    providerId,
    capabilityId: CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id,
    input: kernelInput,
  }
}

export function createFakeCodevalancheAgentExternalAgentRunProvider(input: {
  id: string
  transport: CodevalancheAgentProviderExecutor["transport"]
  realWorkspaceFiles?: Record<string, string>
  worktreeFiles: Record<string, string>
  plannedWrites?: Record<string, string>
  evidence?: string[]
  stdout?: string[]
  diffArtifact?: CodevalancheAgentExternalAgentDiffArtifact
}): CodevalancheAgentProviderExecutor & { worktreeFiles: Record<string, string> } {
  const worktreeFiles = { ...input.worktreeFiles }
  async function executeStreaming(
    request: CodevalancheAgentProviderRequest,
    emit: Parameters<NonNullable<CodevalancheAgentProviderExecutor["executeStreaming"]>>[1],
  ) {
    if (request.capabilityId !== CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id) {
      return { ok: false as const, error: { code: "unsupported_capability", message: request.capabilityId } }
    }
    const runInput = normalizeCodevalancheAgentExternalAgentInput(request.input)
    emit.started()
    for (const line of input.evidence || []) {
      emit.evidence({ kind: "stream_json", content: line })
    }
    for (const chunk of input.stdout || []) {
      emit.stdout(chunk)
    }
    for (const [relativePath, content] of Object.entries(input.plannedWrites || {})) {
      worktreeFiles[relativePath] = content
    }
    const diffArtifact =
      input.diffArtifact ||
      buildSyntheticDiffArtifact(worktreeFiles, input.plannedWrites || {})
    emit.exited(0)
    return {
      ok: true as const,
      output: {
        worktreePath: runInput.workspaceRoot,
        exitCode: 0,
        // BYTE-EXACT ON PURPOSE — the fake provider honours the same native
        // workspace-change payload contract as real harness adapters.
        diffArtifact,
        evidenceCount: (input.evidence || []).length + 1,
      } satisfies CodevalancheAgentExternalAgentRunOutput,
    }
  }

  return {
    id: input.id,
    transport: input.transport,
    worktreeFiles,
    async execute(request) {
      return executeStreaming(request, {
        started() {},
        stdout() {},
        stderr() {},
        evidence() {},
        approvalRequested() {},
        exited() {},
      })
    },
    executeStreaming,
  }
}

export function normalizeCodevalancheAgentExternalAgentInput(input: unknown): CodevalancheAgentExternalAgentRunInput {
  const value = input as CodevalancheAgentExternalAgentRawRunInput
  const reasoningEffort = normalizeExternalAgentReasoningEffort(value.reasoningEffort)
  const nativeParameter = normalizeExternalAgentNativeParameter(value.nativeParameter)
  const executionContext = normalizeCodevalancheComposerExecutionContext(value.executionContext)
  const attachmentIdentity = normalizeExternalAgentAttachmentIdentity(value)
  return {
    workspaceRoot: String(value.workspaceRoot || ""),
    prompt: typeof value.prompt === "string" ? value.prompt : "",
    ...(typeof value.displayPrompt === "string" ? { displayPrompt: value.displayPrompt } : {}),
    ...normalizeCodevalancheAgentExternalRunSelection(value),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(nativeParameter ? { nativeParameter } : {}),
    ...(executionContext ? { executionContext } : {}),
    ...normalizeCodevalancheProjectsInputMetadata(value),
    ...(attachmentIdentity.attachmentBatchId
      ? { attachmentBatchId: attachmentIdentity.attachmentBatchId }
      : {}),
    ...(attachmentIdentity.attachmentIds.length > 0
      ? { attachmentIds: attachmentIdentity.attachmentIds }
      : {}),
  }
}

function normalizeExternalAgentNativeParameter(
  value: unknown,
): CodevalancheAgentExternalAgentRunInput["nativeParameter"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  return typeof candidate.name === "string"
    && candidate.name.length > 0
    && candidate.name.length <= 128
    && typeof candidate.value === "string"
    && candidate.value.length > 0
    && candidate.value.length <= 256
    ? { name: candidate.name, value: candidate.value }
    : undefined
}

function normalizeExternalAgentReasoningEffort(
  value: unknown,
): CodevalancheAgentExternalAgentRunInput["reasoningEffort"] {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && value === value.trim()
    ? value
    : undefined
}
