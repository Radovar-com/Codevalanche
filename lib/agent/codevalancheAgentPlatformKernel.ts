import { buildCodevalancheAgentRunEngineMetadata } from "./codevalancheAgentEngineMetadata.ts"
import type { CodevalancheAgentExternalRunSelection } from "./codevalancheAgentRunSelection.ts"
import {
  CODEVALANCHE_AGENT_ARTIFACT_READ_PAGE_CAPABILITY,
  CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY,
  CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY,
  CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_FS_SEARCH_CAPABILITY,
  CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_LOG_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY,
  CODEVALANCHE_AGENT_MODEL_INVOKE_CAPABILITY,
  CODEVALANCHE_AGENT_WEB_FETCH_CAPABILITY,
  CODEVALANCHE_AGENT_WEB_SEARCH_CAPABILITY,
  CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY,
  CODEVALANCHE_AGENT_MCP_SEARCH_CAPABILITY,
  CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY,
  CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY,
} from "./codevalancheAgentCapabilityRegistry.ts"
import { buildCodevalancheAgentFsWriteRiskKeyForCapability } from "./codevalancheAgentFsWriteRiskKey.ts"
import {
  buildCodevalancheAgentMcpCallRiskKey,
  readCodevalancheAgentMcpCallInput,
} from "./codevalancheAgentMcpContracts.ts"
import {
  createEmptyCodevalancheAgentRunState,
  reduceCodevalancheAgentRunState,
  assertCodevalancheAgentDegradationsAllowMutation,
  assertCodevalancheAgentRunStateAllowsMutation,
  collectCodevalancheAgentEventDegradations,
} from "./codevalancheAgentRunStateReducer.ts"
import { getCodevalancheAgentCapabilityPermissionRequirement } from "./codevalancheAuthorityGrantRequirement.ts"
import { buildCodevalancheAgentTerminalExecRiskKey } from "./codevalancheAgentTerminalRiskKey.ts"
import type { CodevalancheToolPolicyGrant, CodevalancheToolPolicyPermissionMode } from "./codevalancheAgentToolPolicyResolver.ts"
import {
  extractCodevalancheAgentLocalWorkspaceRoot,
  findCodevalancheAgentTerminalDeleteRefusal,
  isCodevalancheAgentTerminalCommandAllowedBySnapshot,
} from "./codevalancheAgentTerminalCommandPolicy.ts"
import { sanitizeCodevalancheAgentWorkerOutput } from "./codevalancheAgentWorkerBoundary.ts"
import type { CodevalancheAuthorityGrant } from "./codevalancheAuthorityGrant.ts"
import type { CodevalancheAgentToolOperationEnvelope } from "./codevalancheAgentToolOperationEnvelope.ts"
import type { CodevalancheVerificationDerivation } from "./codevalancheAgentVerificationDerivation.ts"
import type { CodevalancheRuntimeTruthMode } from "./codevalancheAgentRuntimeTruth.ts"
export { buildCodevalancheAgentRunEngineMetadata }
export { getCodevalancheAgentCapabilityPermissionRequirement }
export {
  CODEVALANCHE_AGENT_ARTIFACT_READ_PAGE_CAPABILITY,
  CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY,
  CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY,
  CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_FS_SEARCH_CAPABILITY,
  CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_LOG_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY,
  CODEVALANCHE_AGENT_MODEL_INVOKE_CAPABILITY,
  CODEVALANCHE_AGENT_WEB_FETCH_CAPABILITY,
  CODEVALANCHE_AGENT_WEB_SEARCH_CAPABILITY,
  CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY,
  CODEVALANCHE_AGENT_MCP_SEARCH_CAPABILITY,
  CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY,
  CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY,
}
export { upcastCodevalancheAgentEvent, validateCodevalancheAgentEventLog } from "./codevalancheAgentEventLogValidation.ts"
export {
  assertCodevalancheAgentDegradationsAllowMutation,
  assertCodevalancheAgentRunStateAllowsMutation,
  collectCodevalancheAgentEventDegradations,
  createEmptyCodevalancheAgentRunState,
  reduceCodevalancheAgentRunState,
}
export {
  CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHUNKS,
  CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHARS,
} from "./codevalancheAgentRunStateHelpers.ts"
export { buildCodevalancheAgentTerminalExecRiskKey }
export { CODEVALANCHE_AGENT_EVENT_KINDS, type CodevalancheAgentEventKind } from "./codevalancheAgentEventKinds.ts"
export type * from "./codevalancheAgentWireTypes.ts"
import type {
  CodevalancheAgentPermissionScope,
  CodevalancheAgentPermissionGrant,
  CodevalancheAgentPermissionBoundary,
  CodevalancheAgentPermission,
  CodevalancheAgentFullAccessAuthority,
  CodevalancheAgentEvent,
  CodevalancheAgentReasoningEffort,
  CodevalancheAgentRunStartedPayload,
  CodevalancheAgentToolResolvedPayload,
  CodevalancheAgentToolFailedPayload,
  CodevalancheAgentPlanProposedPayload,
  CodevalancheAgentApprovalPayload,
  CodevalancheAgentUserQuestion,
  CodevalancheAgentUserQuestionAnswers,
  CodevalancheAgentToolCallProjection,
  CodevalancheAgentRunState,
} from "./codevalancheAgentWireTypes.ts"
export type CodevalancheAgentProposedAction =
  | {
      type: "reject_tool"
      toolCallId: string
      capabilityId: string
      providerId: string
      error: CodevalancheAgentToolFailedPayload["error"]
    }
  | {
      type: "request_approval"
      scope: CodevalancheAgentPermissionScope
      toolCallId: string
      capabilityId: string
      providerId: string
      grant: CodevalancheAgentPermissionGrant
      boundary: CodevalancheAgentPermissionBoundary
      reason: string
      riskKey?: string
    }
  | {
      type: "call_provider"
      capabilityId: string
      providerId: string
      toolCallId: string
      input: unknown
    }

export type CodevalancheAgentProviderRequest = {
  providerId: string
  capabilityId: string
  input: unknown
  runId?: string
  correlationId?: string
  workspace?: CodevalancheAgentRunStartedPayload["workspace"]
  goal?: CodevalancheAgentRunStartedPayload["goal"]
  verifiedPermission?: CodevalancheAgentVerifiedPermissionMarker
  authorityGrant?: CodevalancheAuthorityGrant
  policyContext?: CodevalancheAgentProviderPolicyContext
  operation?: CodevalancheAgentToolOperationEnvelope
  userQuestionResume?: Readonly<{
    requestId: string
    questions: CodevalancheAgentUserQuestion[]
    answers: CodevalancheAgentUserQuestionAnswers
  }>
}

type CodevalancheAgentProviderPolicyContext = {
  requireFullConversationContext?: true
  actor: CodevalancheAgentRunStartedPayload["actor"]
  session?: { id?: string | null; accountId?: string | null; signedIn?: boolean | null } | null
  workspace: CodevalancheAgentRunStartedPayload["workspace"]
  runId: string
  /** Server-ratified linkage across conversation, child runs, and provider session. */
  correlationId?: string | null
  /** Server-ratified lineage copied from the durable run-start event. */
  parentRunId?: string | null
  permissionMode?: CodevalancheToolPolicyPermissionMode
  /** Server-ratified snapshot from the owning Run; never accept this through providerOptions. */
  permissionSnapshot?: readonly CodevalancheAgentPermission[]
  /** Durable Full Access authority minted by the desktop run route from Studio policy. */
  fullAccessAuthority?: CodevalancheAgentFullAccessAuthority | null
  retryOfRunId?: string | null
  runtimeTruthMode?: CodevalancheRuntimeTruthMode | null
  /** Immutable execution selection captured when the run started. */
  modelChoice?: CodevalancheAgentRunStartedPayload["engine"] extends infer E
    ? E extends { modelChoice?: infer M } ? M : never
    : never
  savedGrants?: readonly CodevalancheToolPolicyGrant[] | null
  oneTimeGrants?: readonly CodevalancheToolPolicyGrant[] | null
}

export type CodevalancheAgentProviderResult =
  | {
      ok: true
      output: unknown
      interruption?: Readonly<{
        kind: "ask_user_question"
        request: Readonly<{
          requestId: string
          questions: CodevalancheAgentUserQuestion[]
        }>
      }>
    }
  | {
      ok: false
      output?: unknown
      error: {
        code: string
        message: string
      }
    }

export type CodevalancheAgentVerifiedPermissionMarker = {
  verified: true
  capabilityId: string
  scopes: CodevalancheAgentPermissionScope[]
}

export type CodevalancheAgentCapabilityPermissionCheck =
  | {
      permitted: true
      requiredScopes: CodevalancheAgentPermissionScope[]
      missingScopes: []
    }
  | {
      permitted: false
      requiredScopes: CodevalancheAgentPermissionScope[]
      missingScopes: CodevalancheAgentPermissionScope[]
    }

export type CodevalancheAgentFsReadFileInput = {
  relativePath: string
  encoding?: "utf8"
}

export type CodevalancheAgentFsReadFileOutput = {
  relativePath: string
  content: string
  encoding: "utf8"
}

export type CodevalancheAgentFsListDirInput = {
  relativePath?: string
  maxEntries?: number
}

export type CodevalancheAgentFsListDirEntry = {
  name: string
  relativePath: string
  kind: "file" | "directory"
}

export type CodevalancheAgentFsListDirOutput = {
  relativePath: string
  entries: CodevalancheAgentFsListDirEntry[]
  truncated: boolean
}

export type CodevalancheAgentFsWriteFileInput = {
  relativePath: string
  content: string
  encoding?: "utf8"
}

export type CodevalancheAgentFsWriteFileSnapshot = {
  relativePath: string
  existed: boolean
  previousContent?: string
  encoding: "utf8"
}

export type CodevalancheAgentFsWriteFileOutput = {
  relativePath: string
  bytesWritten: number
  encoding: "utf8"
  snapshot: CodevalancheAgentFsWriteFileSnapshot
}

export type CodevalancheAgentFsEditFileOutput = {
  relativePath: string
  replacements: number
  bytesWritten: number
  encoding: "utf8"
  snapshot: CodevalancheAgentFsWriteFileSnapshot
}

export type CodevalancheAgentTerminalExecInput = {
  command: string
  cwd?: string
  shell?: "powershell" | "cmd" | "git-bash"
  timeoutMs?: number
  reason?: string
  riskApproval?: CodevalancheAgentTerminalRiskApproval
}

type CodevalancheAgentTerminalRiskApproval = {
  approved: true
  category: "terminal_exec"
  ruleId?: string | null
  source?: "allow_once" | "project_rule" | "full_access"
}

export type CodevalancheAgentTerminalExecOutput = {
  command: string
  exitCode: number
  stdout: string
  stderr: string
  derivation?: CodevalancheVerificationDerivation
}

export type CodevalancheAgentGitStatusInput = {
  porcelain?: boolean
}

export type CodevalancheAgentGitStatusOutput = {
  branch?: string
  clean: boolean
  porcelain: string
}

export type CodevalancheAgentGitDiffInput = {
  relativePath?: string
  staged?: boolean
  maxBytes?: number
}

export type CodevalancheAgentGitDiffOutput = {
  relativePath?: string
  staged: boolean
  diff: string
  truncated: boolean
}

type CodevalancheAgentModelInvokeMessage = {
  role: "system" | "user" | "assistant"
  content: string
}

export type CodevalancheAgentModelInvokeInput = {
  providerId: string
  modelId: string
  messages: CodevalancheAgentModelInvokeMessage[]
  displayPrompt?: string
  temperature?: number
  maxTokens?: number
  maxContextTokens?: number
  reasoningEffort?: CodevalancheAgentReasoningEffort
  requestTimeoutMs?: number
  firstChunkTimeoutMs?: number
  interTokenTimeoutMs?: number
}

export type CodevalancheAgentModelInvokeOutput = {
  providerId: string
  modelId: string
  text: string
}

export type CodevalancheAgentPlannerProposeInput = {
  goal: string
  context?: string
  availableCapabilities?: string[]
}

export type CodevalancheAgentPlannerProposeOutput = CodevalancheAgentPlanProposedPayload

export type CodevalancheAgentExternalAgentRunInput = import("../projects/codevalancheProjectsInputMarker.ts").CodevalancheProjectsInputMetadata & {
  executionContext?: import("../codevalanche/workspace/workspaceExecutionContext.ts").CodevalancheComposerExecutionContext
  workspaceRoot: string
  prompt: string
  displayPrompt?: string
  reasoningEffort?: CodevalancheAgentReasoningEffort
  nativeParameter?: import("../ai/codevalancheComposerFastModeCapability.ts").CodevalancheComposerNativeParameter
  /** Trusted-channel attachment identity: IDs only, resolved server-side. */
  attachmentBatchId?: string
  attachmentIds?: string[]
} & CodevalancheAgentExternalRunSelection

export type CodevalancheAgentExternalAgentRunOutput = {
  worktreePath: string
  exitCode: number
  diff: string
  evidenceCount: number
  providerSession?: {
    harnessId: string
    sessionId: string
    correlationId: string
  }
}

export { replayCodevalancheAgentRun } from "./codevalancheAgentRunReplay.ts"

export function decideCodevalancheAgentNextActions(
  state: CodevalancheAgentRunState,
  events: readonly CodevalancheAgentEvent[] = [],
): CodevalancheAgentProposedAction[] {
  if (state.status !== "running") return []
  return state.toolCalls.reduce<CodevalancheAgentProposedAction[]>((actions, toolCall) => {
    if (toolCall.status !== "requested") return actions
      if (toolCall.capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) {
        const error = findCodevalancheAgentTerminalDeleteRefusal(state, toolCall.input)
        if (error) {
          const { toolCallId, capabilityId, providerId } = toolCall
          actions.push({ type: "reject_tool", toolCallId, capabilityId, providerId, error })
          return actions
        }
      }

      const requirement = getCodevalancheAgentCapabilityPermissionRequirement(toolCall.capabilityId)
      if (!requirement) return actions

      if (isCodevalancheAgentToolCallPermittedForNextAction(state, toolCall, events)) {
        actions.push({
          type: "call_provider" as const,
          capabilityId: toolCall.capabilityId,
          providerId: toolCall.providerId,
          toolCallId: toolCall.toolCallId,
          input: toolCall.input,
        })
        return actions
      }

      if (hasPendingApprovalForScope(state, requirement.scope)) return actions

      const riskKey = buildCodevalancheAgentToolRiskKey(state, toolCall)
      actions.push({
        type: "request_approval" as const,
        scope: requirement.scope,
        toolCallId: toolCall.toolCallId,
        capabilityId: toolCall.capabilityId,
        providerId: toolCall.providerId,
        grant: requirement.defaultGrant,
        boundary: "run" as const,
        reason: `${toolCall.capabilityId} requires ${requirement.scope}`,
        ...(riskKey ? { riskKey } : {}),
      })
      return actions
    }, [])
}

function isCodevalancheAgentToolCallPermittedForNextAction(
  state: CodevalancheAgentRunState,
  toolCall: CodevalancheAgentToolCallProjection,
  events: readonly CodevalancheAgentEvent[],
): boolean {
  if (toolCall.capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id) {
    return hasMatchingCodevalancheAgentMcpApprovalEvent(state, toolCall, events)
  }
  if (toolCall.capabilityId !== CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) {
    return assertCodevalancheAgentCapabilityPermitted(state, toolCall.capabilityId).permitted
  }
  if (hasTrustedCodevalancheAgentTerminalSnapshotGrantForToolCall(state, toolCall)) {
    return true
  }
  return hasMatchingCodevalancheAgentTerminalApprovalEvent(state, toolCall, events)
}

function hasMatchingCodevalancheAgentMcpApprovalEvent(
  state: CodevalancheAgentRunState,
  toolCall: CodevalancheAgentToolCallProjection,
  events: readonly CodevalancheAgentEvent[],
): boolean {
  const riskKey = buildCodevalancheAgentToolRiskKey(state, toolCall)
  if (!riskKey) return false
  return events.some((event) => {
    if (event.kind !== "approval.granted") return false
    const payload = event.payload as CodevalancheAgentApprovalPayload
    if (
      payload.scope !== "plugin.execute"
      || payload.capabilityId !== CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id
      || payload.providerId !== toolCall.providerId
      || payload.toolCallId !== toolCall.toolCallId
      || payload.grant !== "auto"
      || payload.boundary !== "run"
      || payload.riskKey !== riskKey
    ) return false
    return events.some((requestEvent) => {
      if (requestEvent.seq >= event.seq || requestEvent.kind !== "approval.requested") return false
      const requested = requestEvent.payload as CodevalancheAgentApprovalPayload
      return requested.approvalId === payload.approvalId
        && requested.scope === payload.scope
        && requested.capabilityId === payload.capabilityId
        && requested.providerId === payload.providerId
        && requested.toolCallId === payload.toolCallId
        && requested.boundary === "run"
        && requested.riskKey === riskKey
    })
  })
}

function hasTrustedCodevalancheAgentTerminalSnapshotGrantForToolCall(
  state: CodevalancheAgentRunState,
  toolCall: CodevalancheAgentToolCallProjection,
): boolean {
  if (!isCodevalancheAgentTerminalCommandAllowedBySnapshot(state, toolCall.input)) return false
  return state.permissionSnapshot.some((permission) =>
    permission.scope === "terminal.exec" &&
    (permission.grant === "auto" || permission.grant === "batch")
  )
}

function hasMatchingCodevalancheAgentTerminalApprovalEvent(
  state: CodevalancheAgentRunState,
  toolCall: CodevalancheAgentToolCallProjection,
  events: readonly CodevalancheAgentEvent[],
): boolean {
  const riskKey = buildCodevalancheAgentToolRiskKey(state, toolCall)
  if (!riskKey) return false
  return events.some((event) => {
    if (event.kind !== "approval.granted" && event.kind !== "approval.batched") return false
    const payload = event.payload as CodevalancheAgentApprovalPayload
    if (
      payload.scope !== "terminal.exec" ||
      payload.capabilityId !== toolCall.capabilityId ||
      payload.providerId !== toolCall.providerId ||
      payload.grant === "deny" ||
      payload.riskKey !== riskKey
    ) {
      return false
    }
    return event.kind === "approval.batched" || payload.toolCallId === toolCall.toolCallId
  })
}

export function assertCodevalancheAgentCapabilityPermitted(
  state: CodevalancheAgentRunState,
  capabilityId: string,
): CodevalancheAgentCapabilityPermissionCheck {
  if (capabilityId === CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id) {
    return { permitted: true, requiredScopes: [], missingScopes: [] }
  }
  const requirement = getCodevalancheAgentCapabilityPermissionRequirement(capabilityId)
  if (!requirement) {
    return { permitted: false, requiredScopes: [], missingScopes: [] }
  }

  const granted = state.effectivePermissions.some((permission) =>
    permission.scope === requirement.scope && (permission.grant === "auto" || permission.grant === "batch"),
  )
  if (granted) {
    return { permitted: true, requiredScopes: [requirement.scope], missingScopes: [] }
  }
  return { permitted: false, requiredScopes: [requirement.scope], missingScopes: [requirement.scope] }
}

export function buildCodevalancheAgentVerifiedPermissionMarker(
  state: CodevalancheAgentRunState,
  capabilityId: string,
): CodevalancheAgentVerifiedPermissionMarker | null {
  const check = assertCodevalancheAgentCapabilityPermitted(state, capabilityId)
  if (!check.permitted) return null
  return { verified: true, capabilityId, scopes: [...check.requiredScopes] }
}

export function requiresCodevalancheAgentVerifiedPermissionMarker(capabilityId: string): boolean {
  return (
    capabilityId === CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id ||
    capabilityId === CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY.id ||
    capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id ||
    capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id
  )
}

export function hasCodevalancheAgentVerifiedPermissionMarker(
  request: CodevalancheAgentProviderRequest,
  capabilityId: string,
): boolean {
  const marker = request.verifiedPermission
  if (!marker || marker.verified !== true) return false
  if (marker.capabilityId !== capabilityId) return false
  const requirement = getCodevalancheAgentCapabilityPermissionRequirement(capabilityId)
  if (!requirement) return false
  return marker.scopes.includes(requirement.scope)
}

export function buildCodevalancheAgentFsReadFileProviderRequest(
  providerId: string,
  input: CodevalancheAgentFsReadFileInput,
): CodevalancheAgentProviderRequest {
  return { providerId, capabilityId: CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY.id, input: { relativePath: input.relativePath, encoding: input.encoding || "utf8" } }
}

export function buildCodevalancheAgentFsListDirProviderRequest(
  providerId: string,
  input: CodevalancheAgentFsListDirInput = {},
): CodevalancheAgentProviderRequest {
  return { providerId, capabilityId: CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY.id, input: { relativePath: input.relativePath || ".", maxEntries: input.maxEntries } }
}

export function buildCodevalancheAgentGitStatusProviderRequest(
  providerId: string,
  input: CodevalancheAgentGitStatusInput = {},
): CodevalancheAgentProviderRequest {
  return { providerId, capabilityId: CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY.id, input: { porcelain: input.porcelain !== false } }
}

export function buildCodevalancheAgentGitDiffProviderRequest(
  providerId: string,
  input: CodevalancheAgentGitDiffInput = {},
): CodevalancheAgentProviderRequest {
  return { providerId, capabilityId: CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY.id, input: { relativePath: input.relativePath, staged: input.staged === true, maxBytes: input.maxBytes } }
}

export function buildCodevalancheAgentToolResolvedEventFromProviderResult(input: {
  baseEvent: Pick<CodevalancheAgentEvent, "v" | "runId" | "seq" | "ts">
  toolCallId: string
  request: CodevalancheAgentProviderRequest
  result: CodevalancheAgentProviderResult
  operation?: CodevalancheAgentToolOperationEnvelope
}): CodevalancheAgentEvent {
  if (input.result.ok) {
    const workerOutput = input.request.capabilityId === CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id
      ? sanitizeCodevalancheAgentWorkerOutput(input.result.output)
      : null
    return {
      ...input.baseEvent,
      kind: "tool.resolved",
      payloadV: 1,
      payload: {
        toolCallId: input.toolCallId,
        capabilityId: input.request.capabilityId,
        providerId: input.request.providerId,
        output: workerOutput?.output ?? input.result.output,
        ...(workerOutput ? { workerBoundary: workerOutput.verdict } : {}),
        ...(input.request.authorityGrant ? { authorityGrant: input.request.authorityGrant } : {}),
        ...(input.operation ? { operation: input.operation } : {}),
      } satisfies CodevalancheAgentToolResolvedPayload,
    }
  }

  const failedResult = input.result as Extract<CodevalancheAgentProviderResult, { ok: false }>
  return {
    ...input.baseEvent,
    kind: "tool.failed",
    payloadV: 1,
    payload: {
      toolCallId: input.toolCallId,
      capabilityId: input.request.capabilityId,
      providerId: input.request.providerId,
      output: failedResult.output,
      ...(input.request.authorityGrant ? { authorityGrant: input.request.authorityGrant } : {}),
      error: failedResult.error,
      ...(input.operation ? { operation: input.operation } : {}),
    } satisfies CodevalancheAgentToolFailedPayload,
  }
}

function hasPendingApprovalForScope(state: CodevalancheAgentRunState, scope: CodevalancheAgentPermissionScope): boolean {
  if (state.status !== "waiting_approval") return false
  return state.pendingApprovalIds.some((approvalId) => approvalId.includes(scope.replace(".", "_")))
}

function buildCodevalancheAgentToolRiskKey(state: CodevalancheAgentRunState, toolCall: CodevalancheAgentToolCallProjection): string | undefined {
  if (toolCall.capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id) {
    try {
      return buildCodevalancheAgentMcpCallRiskKey(readCodevalancheAgentMcpCallInput(toolCall.input))
    } catch {
      return undefined
    }
  }
  const fsWriteRiskKey = buildCodevalancheAgentFsWriteRiskKeyForCapability({ capabilityId: toolCall.capabilityId, relativePath: (toolCall.input as { relativePath?: string | null } | undefined)?.relativePath })
  if (fsWriteRiskKey) return fsWriteRiskKey
  if (toolCall.capabilityId !== CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) return undefined
  const input = toolCall.input as CodevalancheAgentTerminalExecInput | undefined
  const workspaceRoot = extractCodevalancheAgentLocalWorkspaceRoot(state.workspace?.rootRef)
  const cwd = typeof input?.cwd === "string" && input.cwd.trim() ? input.cwd : workspaceRoot
  return buildCodevalancheAgentTerminalExecRiskKey({ command: input?.command, cwd, shell: input?.shell, workspaceRoot })
}
