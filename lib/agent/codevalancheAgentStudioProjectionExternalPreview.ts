import type {
  CodevalancheAgentEvidencePayload,
  CodevalancheAgentRunState,
  CodevalancheAgentToolCallProjection,
} from "./codevalancheAgentPlatformKernel.ts"
import type {
  CodevalancheAgentStudioCodexRun,
  CodevalancheAgentStudioExternalDiffPreview,
  CodevalancheAgentStudioRunFileSafetyEntry,
  CodevalancheAgentStudioWorkspaceMutationAudit,
} from "./codevalancheAgentStudioProjection.ts"
import { classifyCodevalancheModelSelection } from "../ai/codevalancheProviderContracts.ts"
import { normalizeCodevalancheNativePermission } from "../ai/codevalancheNativePermission.ts"
import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"
import {
  extractCodevalancheAgentUnifiedDiffChangedPaths,
} from "./codevalancheAgentUnifiedDiffPaths.ts"
import { readCodevalancheAgentProviderAnswer } from "./codevalancheAgentRunAnswerText.ts"

/**
 * The one capability whose resolved output carries the turn's diff.
 *
 * This used to be a three-member set that also held `fs.write_file` and
 * `fs.edit_file`, on the claim that internal diff-gated mutations "resolve with
 * the same diff-artifact output shape as external agent runs". They never did:
 * `CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY` and its edit twin require
 * `["relativePath", "bytesWritten", "encoding", "snapshot"]` and have declared
 * no `diffArtifact` in any version since the set was written (fd085105b,
 * 2026-06-10). So the membership could never PRODUCE a preview, and — because
 * the search below takes the LAST match — it could take one away: an internal
 * write landing after an external run made the whole turn's diff, assistant
 * message, Codex telemetry, mutation audit and proof-card claims disappear.
 *
 * Pinned by `tests/codevalanche-agent-studio-external-diff-capability-set`.
 */
const DIFF_REVIEWED_CAPABILITY_ID = "external_agent.run"
const MAX_UNIFIED_DIFF_PREVIEW_LINES = 48
const MAX_UNIFIED_DIFF_PREVIEW_BYTES = 65_536

export function extractChangedPathsFromUnifiedDiff(diff: string): string[] {
  return extractCodevalancheAgentUnifiedDiffChangedPaths(diff)
}

export function findLatestExternalAgentToolCall(
  toolCalls: CodevalancheAgentToolCallProjection[],
): CodevalancheAgentToolCallProjection | null {
  for (const toolCall of [...toolCalls].reverse()) {
    if (toolCall.capabilityId === DIFF_REVIEWED_CAPABILITY_ID) return toolCall
  }
  return null
}

type DiffCall = Pick<CodevalancheAgentToolCallProjection, "toolCallId" | "capabilityId" | "providerId" | "status" | "input" | "output">
type AuditContext = Pick<CodevalancheAgentRunState, "runId"> & {
  workspace: Pick<NonNullable<CodevalancheAgentRunState["workspace"]>, "id"> | null
  engine?: { modelChoice?: { harnessId?: string | null } | null } | null
}

export function buildExternalDiffPreview(
  toolCall: DiffCall,
  evidence: readonly Pick<CodevalancheAgentEvidencePayload, "toolCallId">[],
): CodevalancheAgentStudioExternalDiffPreview | null {
  if (toolCall.status !== "resolved") return null
  const output = toolCall.output as {
    worktreePath?: unknown
    diffArtifact?: { artifactId?: unknown; format?: unknown; content?: unknown; omittedCreatedPaths?: unknown }
    evidenceCount?: unknown
  } | null
  const artifact = output?.diffArtifact
  if (!output || artifact?.format !== "unified_diff") return null
  const unifiedDiff = redactCodevalancheAgentStudioProjectionText(String(artifact.content || ""))
  const omittedPaths = Array.isArray(artifact.omittedCreatedPaths)
    ? artifact.omittedCreatedPaths.filter((entry): entry is string => typeof entry === "string").map(redactCodevalancheAgentStudioProjectionText)
    : []
  if (!unifiedDiff.trim() && omittedPaths.length === 0) return null
  const changedPaths = [...new Set([...extractChangedPathsFromUnifiedDiff(unifiedDiff), ...omittedPaths])]
  const diffStats = summarizeUnifiedDiff(unifiedDiff)
  const preview = buildUnifiedDiffPreview(unifiedDiff)
  const evidenceCount = typeof output.evidenceCount === "number"
    ? output.evidenceCount
    : evidence.filter((item) => item.toolCallId === toolCall.toolCallId).length
  return {
    approvalId: `external_diff_${toolCall.toolCallId}`,
    toolCallId: toolCall.toolCallId,
    artifactId: String(artifact.artifactId || `diff_${toolCall.toolCallId}`),
    worktreePath: String(output.worktreePath || ""),
    changedPaths,
    unifiedDiff,
    unifiedDiffPreview: preview.text,
    previewTruncated: preview.truncated || omittedPaths.length > 0,
    addedLineCount: diffStats.addedLineCount,
    deletedLineCount: diffStats.deletedLineCount,
    evidenceCount,
    // Only `external_agent.run` reaches here through the search above, and the
    // two direct callers in tests pass the same capability. The former
    // "internal_edit" arm named a producer that never existed.
    source: "external_agent",
  }
}

export function buildCodexRunPreview(
  toolCall: CodevalancheAgentToolCallProjection,
  state: CodevalancheAgentRunState,
): CodevalancheAgentStudioCodexRun | null {
  const selectedModelId = state.engine?.selectedModelId?.trim() || ""
  const selection = classifyCodevalancheModelSelection(selectedModelId)
  if (
    toolCall.status !== "resolved"
    || toolCall.capabilityId !== "external_agent.run"
    || toolCall.providerId !== "external-agent"
    || selection.kind !== "qualified"
    || selection.driverId !== "codex"
  ) return null
  const output = toolCall.output as { codex?: unknown } | null
  const codex = output?.codex as Record<string, unknown> | null | undefined
  if (
    !codex
    || (
      codex.format !== "codevalanche.codex_cli.run_telemetry.v1"
      && codex.format !== "creator.codex_cli.run_telemetry.v1"
    )
  ) return null
  const rawThreadId = typeof codex.threadId === "string" && codex.threadId.trim()
    ? codex.threadId.trim()
    : null
  const threadId = rawThreadId ? redactCodevalancheAgentStudioProjectionText(rawThreadId) : null
  return {
    format: "codevalanche.codex_cli.run_telemetry.v1",
    threadId,
    usage: normalizeCodevalancheAgentStudioCodexUsage(codex.usage),
    usageProjection: normalizeCodevalancheAgentStudioCodexUsageProjection(codex.usageProjection),
    contextWindow: normalizeCodevalancheAgentStudioCodexContextWindow(
      codex.contextWindow,
      codex.runtime === "app-server" ? rawThreadId : null,
      selectedModelId,
    ),
    eventCounts: normalizeCodevalancheAgentStudioNumberRecord(codex.eventCounts),
    itemCounts: normalizeCodevalancheAgentStudioNumberRecord(codex.itemCounts),
  }
}

function normalizeCodevalancheAgentStudioCodexContextWindow(
  value: unknown,
  parentThreadId: string | null,
  selectedModelId: string,
): CodevalancheAgentStudioCodexRun["contextWindow"] {
  const snapshot = value as Record<string, unknown> | null
  if (
    !snapshot
    || typeof snapshot !== "object"
    || Array.isArray(snapshot)
    || !parentThreadId
    || (
      snapshot.format !== "codevalanche.codex_app_server.context_window.v1"
      && snapshot.format !== "creator.codex_app_server.context_window.v1"
    )
    || snapshot.status !== "exact"
    || snapshot.source !== "thread_token_usage_last"
    || !isBoundedContextIdentity(snapshot.selectedModelId)
    || snapshot.selectedModelId !== selectedModelId
    || !isOpaqueContextProviderInstanceId(snapshot.connectionId)
    || !isBoundedContextIdentity(snapshot.threadId)
    || snapshot.threadId !== parentThreadId
    || !isBoundedContextIdentity(snapshot.turnId)
    || !isSafeContextTokenCount(snapshot.activeContextTokens)
    || !(
      snapshot.modelContextWindowTokens === null
      || (
        isSafeContextTokenCount(snapshot.modelContextWindowTokens)
        && snapshot.modelContextWindowTokens > 0
      )
    )
  ) return null
  return {
    format: "codevalanche.codex_app_server.context_window.v1",
    status: "exact",
    source: "thread_token_usage_last",
    selectedModelId: redactCodevalancheAgentStudioProjectionText(snapshot.selectedModelId),
    connectionId: snapshot.connectionId,
    threadId: redactCodevalancheAgentStudioProjectionText(snapshot.threadId),
    turnId: redactCodevalancheAgentStudioProjectionText(snapshot.turnId),
    activeContextTokens: snapshot.activeContextTokens,
    modelContextWindowTokens: snapshot.modelContextWindowTokens,
  }
}

function isBoundedContextIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
}

function isSafeContextTokenCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function isOpaqueContextProviderInstanceId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value)
}

/**
 * Live defect 3: the files the write-safety guard saw this run delete or leave
 * empty (`workspaceWriteSafety` on the run's own output), as structured entries
 * for the run's changes card -- no longer an English section in the answer.
 *
 * Null when the guard took no baseline (it then observed nothing, which is not
 * the same as "nothing happened") or saw neither. The report is persisted run
 * state, so a field an older build did not write, or a value of the wrong
 * shape, is skipped rather than trusted.
 */
export function buildRunFileSafetyPreview(
  toolCall: CodevalancheAgentToolCallProjection,
): CodevalancheAgentStudioRunFileSafetyEntry[] | null {
  if (toolCall.status !== "resolved" && toolCall.status !== "failed") return null
  const safety = (toolCall.output as { workspaceWriteSafety?: unknown } | null)?.workspaceWriteSafety
  if (!safety || typeof safety !== "object" || Array.isArray(safety)) return null
  const report = safety as Record<string, unknown>
  if (report.baselineCaptured !== true) return null
  const entries: CodevalancheAgentStudioRunFileSafetyEntry[] = []
  const readRecords = (value: unknown) => Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === "object" && !Array.isArray(item) && isFileSafetyPath(item.path))
    : []
  const readStrings = (value: unknown) => Array.isArray(value) ? value.filter(isFileSafetyPath) : []
  for (const item of readRecords(report.restoredEmptiedPaths)) {
    if (typeof item.restoredBytes !== "number" || !Number.isSafeInteger(item.restoredBytes) || item.restoredBytes < 0) continue
    entries.push({ kind: "emptied_restored", path: redactCodevalancheAgentStudioProjectionText(item.path as string), restoredBytes: item.restoredBytes })
  }
  for (const item of readRecords(report.unrestoredEmptiedPaths)) {
    if (item.reason !== "unsaved_changes_before_run" && item.reason !== "never_committed" && item.reason !== "left_to_git") continue
    entries.push({ kind: "emptied_unrestored", path: redactCodevalancheAgentStudioProjectionText(item.path as string), reason: item.reason })
  }
  for (const filePath of readStrings(report.deletedPaths)) {
    entries.push({ kind: "deleted_untracked", path: redactCodevalancheAgentStudioProjectionText(filePath) })
  }
  for (const filePath of readStrings(report.deletedTrackedPaths)) {
    entries.push({ kind: "deleted_tracked", path: redactCodevalancheAgentStudioProjectionText(filePath) })
  }
  return entries.length > 0 ? entries : null
}

function isFileSafetyPath(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 4096
}

const DIRECT_WORKSPACE_MUTATION_AUDIT_FORMAT = "codevalanche.direct_workspace.mutation_audit.v1"
const LEGACY_DIRECT_WORKSPACE_MUTATION_AUDIT_FORMAT = "creator.direct_workspace.mutation_audit.v1"
const NATIVE_WORKSPACE_OBSERVATION_AUDIT_FORMAT = "codevalanche.native_workspace_observation.v1"

export function buildWorkspaceMutationAuditPreview(
  toolCall: DiffCall,
  state: AuditContext,
): CodevalancheAgentStudioWorkspaceMutationAudit | null {
  if (toolCall.status !== "resolved" && toolCall.status !== "failed") return null
  const output = toolCall.output as { workspaceMutationAudit?: unknown } | null
  const audit = output?.workspaceMutationAudit as Record<string, unknown> | null | undefined
  if (
    !audit
    || (
      audit.format !== DIRECT_WORKSPACE_MUTATION_AUDIT_FORMAT
      && audit.format !== NATIVE_WORKSPACE_OBSERVATION_AUDIT_FORMAT
      && audit.format !== LEGACY_DIRECT_WORKSPACE_MUTATION_AUDIT_FORMAT
    )
    || !isBoundWorkspaceMutationAuditState(state, toolCall, audit)
    || typeof audit.artifactId !== "string"
    || (audit.diffSha256 !== null && typeof audit.diffSha256 !== "string")
    || !Array.isArray(audit.changedPaths)
    || !audit.changedPaths.every(isSafeWorkspaceRelativeAuditPath)
    || (audit.status !== "captured" && audit.status !== "no_changes")
    || (audit.status === "captured"
      ? !isSha256(audit.diffSha256) || audit.changedPaths.length === 0
      : audit.diffSha256 !== null || audit.changedPaths.length !== 0)
  ) return null
  const diffPreview = readWorkspaceMutationAuditDiffPreview(audit)
  if (hasAnyWorkspaceMutationAuditDiffPreviewField(audit) && !diffPreview) return null
  return {
    format: audit.format === NATIVE_WORKSPACE_OBSERVATION_AUDIT_FORMAT
      ? NATIVE_WORKSPACE_OBSERVATION_AUDIT_FORMAT
      : DIRECT_WORKSPACE_MUTATION_AUDIT_FORMAT,
    artifactId: redactCodevalancheAgentStudioProjectionText(audit.artifactId),
    ...(audit.format === NATIVE_WORKSPACE_OBSERVATION_AUDIT_FORMAT
      ? {
          workspaceId: redactCodevalancheAgentStudioProjectionText(String(audit.workspaceId)),
          executionMode: normalizeCodevalancheNativePermission(audit.executionMode,
            typeof state.engine?.modelChoice?.harnessId === "string" ? state.engine.modelChoice.harnessId : null)!,
        }
      : {}),
    diffSha256: audit.diffSha256 === null
      ? null
      : redactCodevalancheAgentStudioProjectionText(audit.diffSha256),
    changedPaths: audit.changedPaths.map((changedPath) =>
      redactCodevalancheAgentStudioProjectionText(String(changedPath))
    ),
    status: audit.status,
    ...(diffPreview || {}),
  }
}

/**
 * Each identity binds under its OWN rules and only its own rules — the
 * dispatcher never lets a record borrow the other arm's (weaker or stronger)
 * requirements, so accepting both identities loosens neither.
 */
function isBoundWorkspaceMutationAuditState(
  state: AuditContext,
  toolCall: DiffCall,
  audit: Record<string, unknown>,
): boolean {
  if (
    audit.format === DIRECT_WORKSPACE_MUTATION_AUDIT_FORMAT
    || audit.format === LEGACY_DIRECT_WORKSPACE_MUTATION_AUDIT_FORMAT
  ) {
    return isBoundDirectWorkspaceAuditState(state, toolCall, audit)
  }
  if (audit.format === NATIVE_WORKSPACE_OBSERVATION_AUDIT_FORMAT) {
    return isBoundNativeWorkspaceObservationAuditState(state, toolCall, audit)
  }
  return false
}

function isBoundNativeWorkspaceObservationAuditState(
  state: AuditContext,
  toolCall: DiffCall,
  audit: Record<string, unknown>,
): boolean {
  const runId = state.runId?.trim() || ""
  const workspaceId = state.workspace?.id?.trim() || ""
  const expectedHarnessId = state.engine?.modelChoice?.harnessId
  const input = isRecord(toolCall.input) ? toolCall.input : null
  const output = isRecord(toolCall.output) ? toolCall.output : null
  const diffArtifact = output && isRecord(output.diffArtifact) ? output.diffArtifact : null
  const auditExecutionMode = normalizeCodevalancheNativePermission(audit.executionMode,
    typeof expectedHarnessId === "string" ? expectedHarnessId : null)
  const inputExecutionMode = normalizeCodevalancheNativePermission(input?.nativePermission,
    typeof expectedHarnessId === "string" ? expectedHarnessId : null)
  if (
    !runId || !workspaceId || !expectedHarnessId
    || toolCall.status !== "resolved"
    || toolCall.capabilityId !== "external_agent.run"
    || toolCall.providerId !== "external-agent"
    || audit.artifactId !== `native-observation:${runId}`
    || audit.workspaceId !== workspaceId
    || !auditExecutionMode || !inputExecutionMode
    || auditExecutionMode.contractId !== inputExecutionMode.contractId
    || auditExecutionMode.value !== inputExecutionMode.value
    || JSON.stringify(auditExecutionMode.native) !== JSON.stringify(inputExecutionMode.native)
    || !diffArtifact || diffArtifact.format !== "unified_diff"
    || typeof diffArtifact.content !== "string"
    || diffArtifact.unavailable === true
  ) return false

  const omittedPaths = Array.isArray(diffArtifact.omittedCreatedPaths)
    ? diffArtifact.omittedCreatedPaths.filter((candidate): candidate is string => typeof candidate === "string")
    : []
  const diffPaths = [...new Set([...extractChangedPathsFromUnifiedDiff(diffArtifact.content), ...omittedPaths])]
  const auditedPaths = audit.changedPaths as string[]
  if (audit.status === "captured") {
    return diffPaths.length > 0
      && audit.diffSha256 === sha256Utf8(diffArtifact.content)
      && sameStringArray(auditedPaths, diffPaths)
  }
  return diffArtifact.content.trim().length === 0
    && omittedPaths.length === 0
    && audit.diffSha256 === null
    && auditedPaths.length === 0
}

/**
 * Binding for the direct-workspace identity: the workspace tier, mirroring
 * what `workspace_verified` means at the provider seam as far as the run
 * state can see it — a real run and workspace, the external-agent tool call,
 * and a WRITE-capable non-Full mode. Deliberately no full-access authority
 * requirement (that is the Full tier's evidence and edit/auto runs never
 * carry it), and deliberately no acceptance of native Full here: a direct-
 * workspace record shown against an unrestricted run would misstate dispatch.
 */
function isBoundDirectWorkspaceAuditState(
  state: AuditContext,
  toolCall: DiffCall,
  audit: Record<string, unknown>,
): boolean {
  const runId = state.runId?.trim() || ""
  const workspaceId = state.workspace?.id?.trim() || ""
  return Boolean(
    runId
    && workspaceId
    && toolCall.capabilityId === "external_agent.run"
    && toolCall.providerId === "external-agent"
    && audit.artifactId === `direct-workspace:${runId}`
  )
}

function isSafeWorkspaceRelativeAuditPath(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 4_096 || value.includes("\0")) return false
  const normalized = value.replace(/\\/g, "/")
  if (normalized.startsWith("/") || /^[a-z]:/iu.test(normalized)) return false
  return !normalized.split("/").some((segment) => segment === "..")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
}

function readWorkspaceMutationAuditDiffPreview(
  audit: Record<string, unknown>,
): Pick<
  CodevalancheAgentStudioWorkspaceMutationAudit,
  "unifiedDiffPreview" | "previewTruncated" | "addedLineCount" | "deletedLineCount"
> | null {
  if (
    typeof audit.unifiedDiffPreview !== "string"
    || !audit.unifiedDiffPreview.trim()
    || !isSha256(audit.unifiedDiffPreviewSha256)
    || typeof audit.previewTruncated !== "boolean"
    || !isNonNegativeInteger(audit.addedLineCount)
    || !isNonNegativeInteger(audit.deletedLineCount)
  ) return null
  const previewSha256 = sha256Utf8(audit.unifiedDiffPreview)
  if (previewSha256 !== audit.unifiedDiffPreviewSha256) return null
  const previewPaths = extractChangedPathsFromUnifiedDiff(audit.unifiedDiffPreview)
  if (
    previewPaths.length === 0
    || !previewPaths.every(isSafeWorkspaceRelativeAuditPath)
  ) return null
  const auditedPaths = audit.changedPaths as string[]
  const visibleCounts = summarizeUnifiedDiffHunks(audit.unifiedDiffPreview)
  if (audit.previewTruncated) {
    if (
      !previewPaths.every((previewPath) => auditedPaths.includes(previewPath))
      || audit.addedLineCount < visibleCounts.addedLineCount
      || audit.deletedLineCount < visibleCounts.deletedLineCount
    ) return null
  } else if (
    previewSha256 !== audit.diffSha256
    || !sameStringArray(previewPaths, auditedPaths)
    || audit.addedLineCount !== visibleCounts.addedLineCount
    || audit.deletedLineCount !== visibleCounts.deletedLineCount
  ) return null
  const preview = buildUnifiedDiffPreview(
    redactCodevalancheAgentStudioProjectionText(audit.unifiedDiffPreview),
  )
  return {
    unifiedDiffPreview: preview.text,
    previewTruncated: audit.previewTruncated || preview.truncated,
    addedLineCount: audit.addedLineCount,
    deletedLineCount: audit.deletedLineCount,
  }
}

function hasAnyWorkspaceMutationAuditDiffPreviewField(audit: Record<string, unknown>): boolean {
  return [
    audit.unifiedDiffPreview,
    audit.unifiedDiffPreviewSha256,
    audit.previewTruncated,
    audit.addedLineCount,
    audit.deletedLineCount,
  ].some((value) => value !== undefined)
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export function buildExternalAgentAssistantMessagePreview(toolCall: CodevalancheAgentToolCallProjection): string | null {
  if (toolCall.status !== "resolved") return null
  const message = readCodevalancheAgentProviderAnswer(toolCall.output)
  return message ? redactCodevalancheAgentStudioProjectionText(message) : null
}

function normalizeCodevalancheAgentStudioCodexUsageProjection(
  value: unknown,
): CodevalancheAgentStudioCodexRun["usageProjection"] {
  const projection = value as Record<string, unknown> | null
  if (
    !projection
    || typeof projection !== "object"
    || Array.isArray(projection)
    || (
      projection.format !== "codevalanche.codex_cli.usage_projection.v1"
      && projection.format !== "creator.codex_cli.usage_projection.v1"
    )
    || projection.providerSnapshotScope !== "thread_cumulative"
    || projection.runScope !== "turn"
    || (projection.status !== "exact" && projection.status !== "unavailable")
  ) {
    return null
  }
  const usage = normalizeCodevalancheAgentStudioCodexUsage(projection.usage)
  if (projection.status === "exact") {
    if (!usage || !isCodevalancheAgentStudioCodexExactUsageProjectionBasis(projection.basis)) return null
    return {
      format: "codevalanche.codex_cli.usage_projection.v1",
      providerSnapshotScope: "thread_cumulative",
      runScope: "turn",
      status: "exact",
      basis: projection.basis,
      usage,
    }
  }
  if (
    projection.usage !== null
    || !isCodevalancheAgentStudioCodexUnavailableUsageProjectionBasis(projection.basis)
  ) return null
  return {
    format: "codevalanche.codex_cli.usage_projection.v1",
    providerSnapshotScope: "thread_cumulative",
    runScope: "turn",
    status: "unavailable",
    basis: projection.basis,
    usage: null,
  }
}

function isCodevalancheAgentStudioCodexExactUsageProjectionBasis(
  value: unknown,
): value is "new_thread_snapshot" | "prior_checkpoint_delta" {
  return value === "new_thread_snapshot"
    || value === "prior_checkpoint_delta"
}

function isCodevalancheAgentStudioCodexUnavailableUsageProjectionBasis(
  value: unknown,
): value is
  | "missing_prior_checkpoint"
  | "missing_prior_cache_write_checkpoint"
  | "invalid_provider_snapshot"
  | "invalid_prior_checkpoint"
  | "non_monotonic_snapshot" {
  return value === "missing_prior_checkpoint"
    || value === "missing_prior_cache_write_checkpoint"
    || value === "invalid_provider_snapshot"
    || value === "invalid_prior_checkpoint"
    || value === "non_monotonic_snapshot"
}

function normalizeCodevalancheAgentStudioCodexUsage(value: unknown): CodevalancheAgentStudioCodexRun["usage"] {
  const usage = value as Record<string, unknown> | null
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null
  const inputTokens = readFiniteProjectionNumber(usage.input_tokens)
  const cachedInputTokens = readFiniteProjectionNumber(usage.cached_input_tokens)
  const cacheWriteInputTokens = usage.cache_write_input_tokens === undefined
    ? undefined
    : readFiniteProjectionNumber(usage.cache_write_input_tokens)
  const outputTokens = readFiniteProjectionNumber(usage.output_tokens)
  const reasoningOutputTokens = readFiniteProjectionNumber(usage.reasoning_output_tokens)
  if (
    inputTokens === null ||
    cachedInputTokens === null ||
    cacheWriteInputTokens === null ||
    outputTokens === null ||
    reasoningOutputTokens === null
  ) {
    return null
  }
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    ...(cacheWriteInputTokens === undefined
      ? {}
      : { cache_write_input_tokens: cacheWriteInputTokens }),
    output_tokens: outputTokens,
    reasoning_output_tokens: reasoningOutputTokens,
  }
}

function normalizeCodevalancheAgentStudioNumberRecord(value: unknown): Record<string, number> {
  const record = value as Record<string, unknown> | null
  if (!record || typeof record !== "object" || Array.isArray(record)) return {}
  const normalized: Record<string, number> = {}
  for (const [key, rawValue] of Object.entries(record)) {
    const numberValue = readFiniteProjectionNumber(rawValue)
    if (numberValue !== null) normalized[key] = numberValue
  }
  return normalized
}

function summarizeUnifiedDiff(diff: string): { addedLineCount: number; deletedLineCount: number } {
  let addedLineCount = 0
  let deletedLineCount = 0
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue
    if (line.startsWith("+")) addedLineCount += 1
    if (line.startsWith("-")) deletedLineCount += 1
  }
  return { addedLineCount, deletedLineCount }
}

function summarizeUnifiedDiffHunks(diff: string): { addedLineCount: number; deletedLineCount: number } {
  let addedLineCount = 0
  let deletedLineCount = 0
  let hunk: { oldRemaining: number; newRemaining: number } | null = null
  for (const line of diff.split(/\r?\n/)) {
    if (hunk) {
      let consumed = true
      if (line.startsWith("\\")) {
        // The no-newline annotation does not consume either side of the hunk.
      } else if (line === "" || line.startsWith(" ")) {
        hunk.oldRemaining -= 1
        hunk.newRemaining -= 1
      } else if (line.startsWith("-")) {
        deletedLineCount += 1
        hunk.oldRemaining -= 1
      } else if (line.startsWith("+")) {
        addedLineCount += 1
        hunk.newRemaining -= 1
      } else {
        consumed = false
        hunk = null
      }
      if (consumed) {
        if (hunk && hunk.oldRemaining <= 0 && hunk.newRemaining <= 0) hunk = null
        continue
      }
    }
    hunk = parseUnifiedDiffHunkCounts(line)
  }
  return { addedLineCount, deletedLineCount }
}

function parseUnifiedDiffHunkCounts(
  line: string,
): { oldRemaining: number; newRemaining: number } | null {
  const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(line)
  if (!match) return null
  return {
    oldRemaining: match[1] === undefined ? 1 : Number(match[1]),
    newRemaining: match[2] === undefined ? 1 : Number(match[2]),
  }
}

function buildUnifiedDiffPreview(diff: string): { text: string; truncated: boolean } {
  const lines = diff.split(/\r?\n/)
  const previewLines = lines.slice(0, MAX_UNIFIED_DIFF_PREVIEW_LINES)
  const bytePreview = truncateUtf8(previewLines.join("\n"), MAX_UNIFIED_DIFF_PREVIEW_BYTES)
  return {
    text: bytePreview.text,
    truncated: lines.length > MAX_UNIFIED_DIFF_PREVIEW_LINES || bytePreview.truncated,
  }
}

function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const encoder = new TextEncoder()
  const characters: string[] = []
  let consumedCodeUnits = 0
  let bytes = 0
  for (const character of value) {
    const nextBytes = encoder.encode(character).byteLength
    if (bytes + nextBytes > maxBytes) break
    characters.push(character)
    bytes += nextBytes
    consumedCodeUnits += character.length
  }
  return {
    text: characters.join(""),
    truncated: consumedCodeUnits < value.length,
  }
}

function sha256Utf8(value: string): string {
  const constants = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ] as const
  const hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]
  const bytes = new TextEncoder().encode(value)
  const bitLength = bytes.byteLength * 8
  const paddedLength = Math.ceil((bytes.byteLength + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(bytes)
  padded[bytes.byteLength] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000), false)
  view.setUint32(paddedLength - 4, bitLength >>> 0, false)
  const words = new Uint32Array(64)

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4, false)
    }
    for (let index = 16; index < 64; index += 1) {
      const before15 = words[index - 15] || 0
      const before2 = words[index - 2] || 0
      const sigma0 = rotateRight(before15, 7) ^ rotateRight(before15, 18) ^ (before15 >>> 3)
      const sigma1 = rotateRight(before2, 17) ^ rotateRight(before2, 19) ^ (before2 >>> 10)
      words[index] = ((words[index - 16] || 0) + sigma0 + (words[index - 7] || 0) + sigma1) >>> 0
    }

    let [a, b, c, d, e, f, g, h] = hash
    for (let index = 0; index < 64; index += 1) {
      const sum1 = rotateRight(e || 0, 6) ^ rotateRight(e || 0, 11) ^ rotateRight(e || 0, 25)
      const choice = ((e || 0) & (f || 0)) ^ (~(e || 0) & (g || 0))
      const temp1 = ((h || 0) + sum1 + choice + constants[index]! + words[index]!) >>> 0
      const sum0 = rotateRight(a || 0, 2) ^ rotateRight(a || 0, 13) ^ rotateRight(a || 0, 22)
      const majority = ((a || 0) & (b || 0)) ^ ((a || 0) & (c || 0)) ^ ((b || 0) & (c || 0))
      const temp2 = (sum0 + majority) >>> 0
      h = g
      g = f
      f = e
      e = ((d || 0) + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    hash[0] = ((hash[0] || 0) + (a || 0)) >>> 0
    hash[1] = ((hash[1] || 0) + (b || 0)) >>> 0
    hash[2] = ((hash[2] || 0) + (c || 0)) >>> 0
    hash[3] = ((hash[3] || 0) + (d || 0)) >>> 0
    hash[4] = ((hash[4] || 0) + (e || 0)) >>> 0
    hash[5] = ((hash[5] || 0) + (f || 0)) >>> 0
    hash[6] = ((hash[6] || 0) + (g || 0)) >>> 0
    hash[7] = ((hash[7] || 0) + (h || 0)) >>> 0
  }

  return hash.map((word) => word.toString(16).padStart(8, "0")).join("")
}

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

function readFiniteProjectionNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}

export function normalizeComparablePath(value: string): string {
  return value
    .trim()
    .replace(/^"|"$/g, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/g, "")
    .toLowerCase()
}

export function buildWorkspaceMutationAuditPreviewWithOverlap(
  toolCall: CodevalancheAgentToolCallProjection,
  state: CodevalancheAgentRunState,
): CodevalancheAgentStudioWorkspaceMutationAudit | null {
  const audit = buildWorkspaceMutationAuditPreview(toolCall, state)
  if (!audit) return null
  const rawAudit = (toolCall.output as { workspaceMutationAudit?: unknown } | null)?.workspaceMutationAudit
  const overlap = readWorkspaceMutationAuditOverlap(rawAudit)
  if (audit.format === "codevalanche.native_workspace_observation.v1"
    && rawAudit && typeof rawAudit === "object" && !Array.isArray(rawAudit)
    && Object.hasOwn(rawAudit, "overlap")
    && (rawAudit as Record<string, unknown>).overlap !== undefined
    && !overlap) return null
  return overlap ? { ...audit, overlap } : audit
}

function readWorkspaceMutationAuditOverlap(value: unknown): CodevalancheAgentStudioWorkspaceMutationAudit["overlap"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const overlap = (value as { overlap?: unknown }).overlap
  if (!overlap || typeof overlap !== "object" || Array.isArray(overlap)) return undefined
  const candidate = overlap as {
    concurrent?: unknown
    peerRunIds?: unknown
    peerRunIdTotal?: unknown
    peerRunIdReturned?: unknown
    peerRunIdsTruncated?: unknown
    attribution?: unknown
  }
  if (candidate.attribution !== "workspace_observed_not_exclusive" || !Array.isArray(candidate.peerRunIds)) return undefined
  const hasPaginationMetadata = candidate.peerRunIdTotal !== undefined
    || candidate.peerRunIdReturned !== undefined
    || candidate.peerRunIdsTruncated !== undefined
  const peerRunIdTotal = hasPaginationMetadata ? candidate.peerRunIdTotal : candidate.peerRunIds.length
  const peerRunIdReturned = hasPaginationMetadata ? candidate.peerRunIdReturned : candidate.peerRunIds.length
  const peerRunIdsTruncated = hasPaginationMetadata ? candidate.peerRunIdsTruncated : false
  if (
    !Number.isInteger(peerRunIdTotal)
    || !Number.isInteger(peerRunIdReturned)
    || typeof peerRunIdsTruncated !== "boolean"
    || (peerRunIdTotal as number) < (peerRunIdReturned as number)
    || peerRunIdReturned !== candidate.peerRunIds.length
    || peerRunIdsTruncated !== ((peerRunIdTotal as number) > (peerRunIdReturned as number))
  ) return undefined
  if (candidate.concurrent === "possible") {
    return candidate.peerRunIds.length === 0 && peerRunIdTotal === 0
      ? {
          concurrent: "possible",
          peerRunIds: [],
          peerRunIdTotal: 0,
          peerRunIdReturned: 0,
          peerRunIdsTruncated: false,
          attribution: "workspace_observed_not_exclusive",
        }
      : undefined
  }
  if (candidate.concurrent !== true || candidate.peerRunIds.length === 0 || candidate.peerRunIds.length > 8
    || !candidate.peerRunIds.every((runId) => typeof runId === "string" && runId.trim().length > 0 && runId.trim().length <= 128)) return undefined
  return {
    concurrent: true,
    peerRunIds: candidate.peerRunIds.map((runId) => redactCodevalancheAgentStudioProjectionText(runId.trim())),
    peerRunIdTotal: peerRunIdTotal as number,
    peerRunIdReturned: peerRunIdReturned as number,
    peerRunIdsTruncated,
    attribution: "workspace_observed_not_exclusive",
  }
}
