import {
  buildCodevalancheToolGrantKeyForDescriptor,
  CODEVALANCHE_TOOL_HOST_REGISTRY,
} from "./codevalancheAgentToolHostRegistry.ts"
import { continuationPolicyContext } from "./codevalancheUsageLimitContinuation.ts"
import { buildCodevalancheAgentFsWriteRiskKeyForCapability } from "./codevalancheAgentFsWriteRiskKey.ts"
import {
  buildCodevalancheAgentMcpCallRiskKey,
  readCodevalancheAgentMcpCallInput,
} from "./codevalancheAgentMcpContracts.ts"
import type {
  CodevalancheToolPolicyGrant,
} from "./codevalancheAgentToolPolicyResolver.ts"
import type { CodevalancheRuntimeTruthMode } from "./codevalancheAgentRuntimeTruth.ts"
import {
  extractCodevalancheAgentLocalWorkspaceRoot,
  findCodevalancheAgentTerminalDeleteRefusal,
  isCodevalancheAgentTerminalCommandAllowedBySnapshot,
} from "./codevalancheAgentTerminalCommandPolicy.ts"
import {
  CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY,
  CODEVALANCHE_AGENT_FS_SEARCH_CAPABILITY,
  CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_LOG_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY,
  CODEVALANCHE_AGENT_MODEL_INVOKE_CAPABILITY,
  CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY,
  CODEVALANCHE_AGENT_MCP_SEARCH_CAPABILITY,
  CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY,
  CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY,
  CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY,
  buildCodevalancheAgentTerminalExecRiskKey,
  type CodevalancheAgentApprovalPayload,
  type CodevalancheAgentEvent,
  type CodevalancheAgentProviderRequest,
  type CodevalancheAgentProviderResult,
  type CodevalancheAgentRunState,
  type CodevalancheAgentToolRequestedPayload,
} from "./codevalancheAgentPlatformKernel.ts"

export type CodevalancheAgentPolicyContextAction = {
  type: "call_provider"
  capabilityId: string
  providerId: string
  toolCallId: string
  input: unknown
}

export function buildCodevalancheAgentProviderPolicyContext(input: {
  state: CodevalancheAgentRunState
  action: CodevalancheAgentPolicyContextAction
  events: readonly CodevalancheAgentEvent[]
  runtimeTruthMode?: CodevalancheRuntimeTruthMode | null
}): Partial<Pick<CodevalancheAgentProviderRequest, "policyContext">> {
  const { state, action, events } = input
  if (!shouldAttachCodevalancheAgentPolicyContext(action.capabilityId)) return {}
  if (!state.actor || !state.workspace || !state.runId) return {}
  if (action.capabilityId === CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id) {
    return {
      policyContext: {
        ...continuationPolicyContext(state.runId, events),
        actor: state.actor,
        workspace: state.workspace,
        runId: state.runId,
        correlationId: state.correlationId,
        parentRunId: state.parentRunId,
        ...(state.engine?.modelChoice ? { modelChoice: { ...state.engine.modelChoice } } : {}),
      },
    }
  }
  return {
    policyContext: {
      actor: state.actor,
      workspace: state.workspace,
      runId: state.runId,
      correlationId: state.correlationId,
      parentRunId: state.parentRunId,
      permissionMode: state.permissionMode ?? "ask",
      permissionSnapshot: state.permissionSnapshot.map((permission) => ({ ...permission })),
      fullAccessAuthority: state.fullAccessAuthority || null,
      retryOfRunId: state.retryOfRunId,
      runtimeTruthMode: input.runtimeTruthMode,
      ...(state.engine?.modelChoice ? { modelChoice: { ...state.engine.modelChoice } } : {}),
      oneTimeGrants: buildCodevalancheAgentOneTimePolicyGrantsForAction({ state, action, events }),
    },
  }
}

export function findCodevalancheAgentApprovalRequestedPayload(
  events: readonly CodevalancheAgentEvent[],
  approvalId: string,
): CodevalancheAgentApprovalPayload | null {
  const event = events.find((item) => item.kind === "approval.requested"
    && (item.payload as CodevalancheAgentApprovalPayload).approvalId === approvalId)
  return event ? event.payload as CodevalancheAgentApprovalPayload : null
}

export function normalizeCodevalancheAgentApprovalEventBoundary(
  scope: CodevalancheAgentApprovalPayload["scope"],
  boundary: CodevalancheAgentApprovalPayload["boundary"],
): CodevalancheAgentApprovalPayload["boundary"] {
  if (scope === "fs.write") return "workspace"
  if (scope === "remote.execute") return "provider"
  return boundary
}

export function canReachSafeCancelledState(state: CodevalancheAgentRunState): boolean {
  return state.toolCalls.every((toolCall) => {
    switch (toolCall.cancelPolicy) {
      case "reversible":
      case "boundary_only":
      case "non_cancelable_after_start":
        // A running provider may still emit a side effect, usage, or failure. The
        // event log must account for that settlement before cancellation closes.
        return toolCall.status !== "running"
    }
  })
}

export function defaultCancelPolicyForCapability(capabilityId: string): CodevalancheAgentToolRequestedPayload["cancelPolicy"] {
  if (capabilityId === CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY.id) return "boundary_only"
  if (capabilityId === CODEVALANCHE_AGENT_FS_SEARCH_CAPABILITY.id) return "boundary_only"
  if (capabilityId === CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id) return "reversible"
  if (capabilityId === CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY.id) return "reversible"
  if (capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) return "non_cancelable_after_start"
  if (capabilityId === CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY.id) return "boundary_only"
  if (capabilityId === CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY.id) return "boundary_only"
  if (capabilityId === CODEVALANCHE_AGENT_GIT_LOG_CAPABILITY.id) return "boundary_only"
  if (capabilityId === CODEVALANCHE_AGENT_MODEL_INVOKE_CAPABILITY.id) return "boundary_only"
  if (capabilityId === CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY.id) return "boundary_only"
  if (capabilityId === CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id) return "boundary_only"
  if (capabilityId === CODEVALANCHE_AGENT_MCP_SEARCH_CAPABILITY.id) return "boundary_only"
  if (capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id) return "non_cancelable_after_start"
  return "boundary_only"
}

function shouldAttachCodevalancheAgentPolicyContext(capabilityId: string): boolean {
  return capabilityId === CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id
}

export function evaluateCodevalancheAgentProviderPolicyContextForAction(input: {
  state: CodevalancheAgentRunState
  action: CodevalancheAgentPolicyContextAction
  request: CodevalancheAgentProviderRequest
}): CodevalancheAgentProviderResult | null {
  const { state, action, request } = input
  if (!isActionBoundPolicyContextCapability(action.capabilityId)) return null
  if (action.capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) {
    const error = findCodevalancheAgentTerminalDeleteRefusal(state, action.input)
    if (error) return { ok: false, error }
  }
  const failure = action.capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id
    ? {
        ok: false as const,
        error: { code: "mcp_call_requires_exact_approval", message: "mcp.call requires an exact one-time policy grant." },
      }
    : action.capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id
    ? {
        ok: false as const,
        error: { code: "terminal_command_requires_approval", message: "terminal.exec requires a matching policy grant." },
      }
    : {
        ok: false as const,
        error: { code: "fs_write_requires_approval", message: "fs.write requires a matching policy grant." },
      }
  if (!request.policyContext) return failure
  if (!state.actor || !state.workspace) return failure
  const expectedKey = buildExpectedActionPolicyGrantKey({ state, action })
  if (!expectedKey) return failure
  const matchingGrant = request.policyContext.oneTimeGrants?.some((grant) =>
    grant.decision === "allow"
    && grant.key.toolId === expectedKey.toolId
    && grant.key.actorId === expectedKey.actorId
    && grant.key.workspaceHash === expectedKey.workspaceHash
    && grant.key.boundary === expectedKey.boundary
    && grant.key.riskKey === expectedKey.riskKey
  )
  if (matchingGrant) return null
  return failure
}

function buildExpectedActionPolicyGrantKey(input: {
  state: CodevalancheAgentRunState
  action: CodevalancheAgentPolicyContextAction
}) {
  const { state, action } = input
  if (!state.actor || !state.workspace) return null
  if (isFsWritePolicyContextCapability(action.capabilityId)) {
    const descriptor = CODEVALANCHE_TOOL_HOST_REGISTRY.require("fs.write")
    return buildCodevalancheToolGrantKeyForDescriptor(descriptor, {
      actor: state.actor,
      workspace: state.workspace,
      riskKey: buildFsWriteRiskKeyForAction(action),
    })
  }
  if (action.capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) {
    const descriptor = CODEVALANCHE_TOOL_HOST_REGISTRY.require("terminal.exec")
    return buildCodevalancheToolGrantKeyForDescriptor(descriptor, {
      actor: state.actor,
      workspace: state.workspace,
      riskKey: buildTerminalExecRiskKeyForAction({ state, action }),
    })
  }
  if (action.capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id) {
    const descriptor = CODEVALANCHE_TOOL_HOST_REGISTRY.require("mcp.call")
    return buildCodevalancheToolGrantKeyForDescriptor(descriptor, {
      actor: state.actor,
      workspace: state.workspace,
      riskKey: buildMcpCallRiskKeyForAction(action),
    })
  }
  return null
}

function buildTerminalExecRiskKeyForAction(input: {
  state: CodevalancheAgentRunState
  action: CodevalancheAgentPolicyContextAction
}): string {
  const terminalInput = input.action.input as {
    command?: string | null
    cwd?: string | null
    shell?: string | null
  } | undefined
  const workspaceRoot = extractCodevalancheAgentLocalWorkspaceRoot(input.state.workspace?.rootRef)
  const cwd = typeof terminalInput?.cwd === "string" && terminalInput.cwd.trim()
    ? terminalInput.cwd
    : workspaceRoot
  return buildCodevalancheAgentTerminalExecRiskKey({
    command: terminalInput?.command,
    cwd,
    shell: terminalInput?.shell,
    workspaceRoot,
  })
}

function isActionBoundPolicyContextCapability(capabilityId: string): boolean {
  return isFsWritePolicyContextCapability(capabilityId)
    || capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id
}

function buildCodevalancheAgentOneTimePolicyGrantsForAction(input: {
  state: CodevalancheAgentRunState
  action: CodevalancheAgentPolicyContextAction
  events: readonly CodevalancheAgentEvent[]
}): CodevalancheToolPolicyGrant[] {
  const { state, action, events } = input
  if (!state.actor || !state.workspace) return []
  if (action.capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id
    && findCodevalancheAgentTerminalDeleteRefusal(state, action.input)) return []
  const expectedKey = buildExpectedActionPolicyGrantKey({ state, action })
  const trustedSnapshotGrants = buildTrustedCodevalancheAgentSnapshotPolicyGrantsForAction({ state, action })
  const eventGrants: CodevalancheToolPolicyGrant[] = events
    .filter((event) => event.kind === "approval.granted" || event.kind === "approval.batched")
    .flatMap((event) => {
      const payload = event.payload as CodevalancheAgentApprovalPayload
      if (
        payload.capabilityId !== action.capabilityId ||
        payload.providerId !== action.providerId ||
        payload.grant === "deny"
      ) {
        return []
      }
      if (action.capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id) {
        if (event.kind !== "approval.granted" || payload.toolCallId !== action.toolCallId) return []
        const request = events.find((requestEvent) => {
          if (requestEvent.seq >= event.seq || requestEvent.kind !== "approval.requested") return false
          const requestPayload = requestEvent.payload as CodevalancheAgentApprovalPayload
          return requestPayload.approvalId === payload.approvalId
            && requestPayload.scope === payload.scope
            && requestPayload.capabilityId === payload.capabilityId
            && requestPayload.providerId === payload.providerId
            && requestPayload.toolCallId === payload.toolCallId
            && requestPayload.boundary === payload.boundary
            && requestPayload.riskKey === payload.riskKey
        })
        if (!request) return []
      }
      if (event.kind === "approval.batched" && action.capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) {
        return expectedKey && payload.riskKey === expectedKey.riskKey ? [payload] : []
      }
      return payload.toolCallId === action.toolCallId ? [payload] : []
    })
    .flatMap((payload): CodevalancheToolPolicyGrant[] => {
      const descriptor = CODEVALANCHE_TOOL_HOST_REGISTRY.require(policyDescriptorToolIdForCapability(action.capabilityId))
      const submittedBoundary = readSubmittedApprovalBoundary(payload)
      if (
        submittedBoundary
        && submittedBoundary !== descriptor.approvalPolicy.grantBoundary
        && isActionBoundPolicyContextCapability(action.capabilityId)
      ) return []
      if (payload.boundary !== descriptor.approvalPolicy.grantBoundary) return []
      const grant: CodevalancheToolPolicyGrant = {
        key: buildCodevalancheToolGrantKeyForDescriptor(descriptor, {
          actor: state.actor,
          workspace: state.workspace,
          riskKey: payload.riskKey,
        }),
        decision: "allow",
        source: "user_approved_once",
        reason: `User approved ${payload.scope} for this run action.`,
      }
      return [grant]
    })
  return [...trustedSnapshotGrants, ...eventGrants]
}

function buildTrustedCodevalancheAgentSnapshotPolicyGrantsForAction(input: {
  state: CodevalancheAgentRunState
  action: CodevalancheAgentPolicyContextAction
}): CodevalancheToolPolicyGrant[] {
  const { state, action } = input
  if (!state.actor || !state.workspace) return []
  if (isFsWritePolicyContextCapability(action.capabilityId)) {
    const hasTrustedFsWriteSnapshot = state.permissionSnapshot.some((permission) =>
      permission.scope === "fs.write" &&
      permission.grant === "auto" &&
      permission.boundary === "run"
    )
    if (!hasTrustedFsWriteSnapshot) return []
    const descriptor = CODEVALANCHE_TOOL_HOST_REGISTRY.require("fs.write")
    return [{
      key: buildCodevalancheToolGrantKeyForDescriptor(descriptor, {
        actor: state.actor,
        workspace: state.workspace,
        riskKey: buildFsWriteRiskKeyForAction(action),
      }),
      decision: "allow",
      source: "policy",
      reason: "Trusted run permission snapshot allows a diff-gated workspace write proposal.",
    }]
  }
  if (action.capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) {
    const hasTrustedTerminalSnapshot = state.permissionSnapshot.some((permission) =>
      permission.scope === "terminal.exec" &&
      (permission.grant === "auto" || permission.grant === "batch") &&
      permission.boundary === "run"
    )
    if (!hasTrustedTerminalSnapshot) return []
    if (!isCodevalancheAgentTerminalCommandAllowedBySnapshot(state, action.input)) return []
    const descriptor = CODEVALANCHE_TOOL_HOST_REGISTRY.require("terminal.exec")
    return [{
      key: buildCodevalancheToolGrantKeyForDescriptor(descriptor, {
        actor: state.actor,
        workspace: state.workspace,
        riskKey: buildTerminalExecRiskKeyForAction({ state, action }),
      }),
      decision: "allow",
      source: "policy",
      reason: "Trusted run permission snapshot allows this exact terminal command with safety gates.",
    }]
  }
  return []
}

function readSubmittedApprovalBoundary(
  payload: CodevalancheAgentApprovalPayload,
): CodevalancheAgentApprovalPayload["boundary"] | undefined {
  const submittedBoundary = (payload as { submittedBoundary?: unknown }).submittedBoundary
  return submittedBoundary === "run" || submittedBoundary === "workspace" || submittedBoundary === "provider"
    ? submittedBoundary
    : undefined
}

function isFsWritePolicyContextCapability(capabilityId: string): boolean {
  return capabilityId === CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY.id
}

function policyDescriptorToolIdForCapability(capabilityId: string): string {
  if (isFsWritePolicyContextCapability(capabilityId)) return "fs.write"
  return capabilityId === CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id ? "remote.execute" : capabilityId
}

function buildFsWriteRiskKeyForAction(action: CodevalancheAgentPolicyContextAction): string {
  const input = action.input as { relativePath?: string | null } | undefined
  return buildCodevalancheAgentFsWriteRiskKeyForCapability({ capabilityId: action.capabilityId, relativePath: input?.relativePath }) || "write_file:unknown"
}

function buildMcpCallRiskKeyForAction(action: CodevalancheAgentPolicyContextAction): string {
  try {
    return buildCodevalancheAgentMcpCallRiskKey(readCodevalancheAgentMcpCallInput(action.input))
  } catch {
    return "mcp.call:invalid"
  }
}
