import {
  buildCodevalancheAgentFsWriteRiskKeyForCapability,
} from "./codevalancheAgentFsWriteRiskKey.ts"
import {
  buildCodevalancheAgentMcpCallRiskKey,
  readCodevalancheAgentMcpCallInput,
} from "./codevalancheAgentMcpContracts.ts"
import {
  CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY,
  CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY,
} from "./codevalancheAgentCapabilityRegistry.ts"
// P09 P9: types only from the platform kernel; its values (and the run-state reducer behind them) stay out of the screen bundle.
import type {
  CodevalancheAgentApprovalPayload,
  CodevalancheAgentEvent,
  CodevalancheAgentPermissionScope,
  CodevalancheAgentProviderRequest,
  CodevalancheAgentRunStartedPayload,
  CodevalancheAgentRunState,
} from "./codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheAgentTerminalExecRiskKey } from "./codevalancheAgentTerminalRiskKey.ts"
import type { CodevalancheToolPolicyGrant } from "./codevalancheAgentToolPolicyResolver.ts"
import {
  getCodevalancheAgentCapabilityPermissionRequirement,
  isCodevalancheAuthorityGrantRequiredCapability,
} from "./codevalancheAuthorityGrantRequirement.ts"

export { isCodevalancheAuthorityGrantRequiredCapability } from "./codevalancheAuthorityGrantRequirement.ts"

import type { CodevalancheAuthorityGrant, EntitlementBasis, GrantExpiry, GrantSource } from "./codevalancheAuthorityGrantTypes.ts"
export type { CodevalancheAuthorityGrant }

const CODEVALANCHE_GENERATION_KERNEL_SERVICE_ACCOUNT_ID = "generation-kernel"
const CODEVALANCHE_GENERATION_KERNEL_COMMIT_POLICY_ID = "codevalanche.generation-kernel.candidate-commit.v1"
const CODEVALANCHE_WORKSPACE_AGENT_LOOP_SERVICE_ACCOUNT_ID = "workspace-agent-loop"
const CODEVALANCHE_WORKSPACE_AGENT_LOOP_PATCH_POLICY_ID = "codevalanche.workspace-agent-loop.patch-write.v1"

// Ratified service-account policies. A grant whose entitlementBasis is
// "service-account-policy" is honored at the mutation floor ONLY when:
// - its actor is the same service account named by the basis;
// - (serviceAccountId, policyId) matches an entry here;
// - the basis scopes and requested capability scope are covered by that entry.
// This checks the basis's origin against an explicit allowlist instead of
// accepting it on shape, closing the class where relabeling a self-minted grant
// from "none-checked" to "service-account-policy" bought authority for free.
// A new service account requires an explicit edit here, which is greppable and
// reviewable.
const RATIFIED_SERVICE_ACCOUNT_POLICIES: ReadonlyArray<{
  serviceAccountId: string
  policyId: string
  scopes: readonly CodevalancheAgentPermissionScope[]
}> = [
  {
    serviceAccountId: CODEVALANCHE_GENERATION_KERNEL_SERVICE_ACCOUNT_ID,
    policyId: CODEVALANCHE_GENERATION_KERNEL_COMMIT_POLICY_ID,
    scopes: ["fs.write"],
  },
  {
    serviceAccountId: CODEVALANCHE_WORKSPACE_AGENT_LOOP_SERVICE_ACCOUNT_ID,
    policyId: CODEVALANCHE_WORKSPACE_AGENT_LOOP_PATCH_POLICY_ID,
    scopes: ["fs.write"],
  },
]

// True only for a service-account-policy grant whose (serviceAccountId, policyId)
// is ratified AND whose ratified entry covers the grant's capability scope.
// Returns false for every other basis kind — the caller decides what that means
// (the mutation floor rejects only service-account-policy grants that are NOT
// ratified; it does not touch none-checked / roles bases).
export function isRatifiedServiceAccountAuthorityGrant(grant: CodevalancheAuthorityGrant): boolean {
  const basis = grant.entitlementBasis
  if (basis.kind !== "service-account-policy") return false
  if (grant.actor.kind !== "service_account" || grant.actor.id !== basis.serviceAccountId) {
    return false
  }
  const entry = RATIFIED_SERVICE_ACCOUNT_POLICIES.find(
    (candidate) =>
      candidate.serviceAccountId === basis.serviceAccountId &&
      candidate.policyId === basis.policyId,
  )
  if (!entry) return false
  if (!basis.scopes.includes(grant.capability.scope)) return false
  return basis.scopes.every((scope) => entry.scopes.includes(scope))
}

export function deriveCodevalancheAuthorityGrant(input: {
  state: CodevalancheAgentRunState
  action: { capabilityId: string; providerId: string; toolCallId: string; input: unknown }
  request: CodevalancheAgentProviderRequest
  events: readonly CodevalancheAgentEvent[]
  entitlementBasis?: EntitlementBasis
}): CodevalancheAuthorityGrant | null {
  if (!isCodevalancheAuthorityGrantRequiredCapability(input.action.capabilityId)) return null
  if (!input.state.actor || !input.state.workspace || !input.state.runId) return null
  const requirement = getCodevalancheAgentCapabilityPermissionRequirement(input.action.capabilityId)
  if (!requirement) return null
  const riskKey = buildAuthorityRiskKey(input)
  const approval = findMatchingApprovalEvent({ ...input, riskKey })
  if (approval) {
    return buildGrant({
      state: input.state,
      capabilityId: input.action.capabilityId,
      scope: requirement.scope,
      riskKey,
      source: "ui-approval",
      backing: { kind: "approval-event", ref: approval.payload.approvalId, eventSeq: approval.event.seq },
      entitlementBasis: input.entitlementBasis,
      expiry: { kind: "point-in-time", eventSeq: approval.event.seq },
    })
  }
  if (input.action.capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id) return null
  const permissionSnapshot = findMatchingPermissionSnapshot(input.state, requirement.scope)
  if (permissionSnapshot) {
    const eventSeq = runStartedEventSeq(input.events)
    return buildGrant({
      state: input.state,
      capabilityId: input.action.capabilityId,
      scope: requirement.scope,
      riskKey,
      source: "policy-auto",
      backing: {
        kind: "permission-snapshot",
        ref: `permissionSnapshot:${permissionSnapshot.scope}:${permissionSnapshot.grant}:${permissionSnapshot.boundary}`,
        eventSeq,
      },
      entitlementBasis: input.entitlementBasis,
      expiry: { kind: "point-in-time", eventSeq },
    })
  }
  const policyGrant = findMatchingPolicyGrant(input.request.policyContext?.oneTimeGrants, riskKey)
  if (policyGrant) {
    const eventSeq = latestPriorEventSeq(input.events)
    return buildGrant({
      state: input.state,
      capabilityId: input.action.capabilityId,
      scope: requirement.scope,
      riskKey,
      source: mapPolicyGrantSource(policyGrant.source),
      backing: { kind: "tool-policy-grant", ref: formatPolicyGrantRef(policyGrant), eventSeq },
      entitlementBasis: input.entitlementBasis,
      expiry: { kind: "point-in-time", eventSeq },
    })
  }
  return null
}

export function deriveCodevalancheWorkspaceToolAuthorityGrant(input: {
  actor: CodevalancheAgentRunStartedPayload["actor"]
  workspace: CodevalancheAgentRunStartedPayload["workspace"]
  runId?: string
  toolName: string
  writeAccess: boolean
  requiresHumanReview: boolean
  riskKey?: string | null
  tokenPresent?: boolean
  grantSource?: GrantSource
  backingKind?: CodevalancheAuthorityGrant["backing"]["kind"]
  backingRef?: string
  backingEventSeq?: number
  entitlementBasis?: EntitlementBasis
  expiry?: GrantExpiry
}): CodevalancheAuthorityGrant | null {
  if (!input.writeAccess) return null
  if (input.requiresHumanReview && !input.tokenPresent) return null
  return buildGrant({
    state: {
      actor: input.actor,
      workspace: input.workspace,
      runId: input.runId || input.workspace.conversationId || "workspace-tool",
    },
    capabilityId: `workspace.${input.toolName}`,
    scope: workspaceToolScope(input.toolName),
    riskKey: input.riskKey || null,
    source: input.grantSource || (input.requiresHumanReview ? "one-time-grant" : "policy-auto"),
    backing: {
      kind: input.backingKind || "workspace-tool-policy",
      ref: input.backingRef ||
        (input.requiresHumanReview ? `human-review:${input.toolName}` : `tool-definition:${input.toolName}`),
      eventSeq: input.backingEventSeq ?? 0,
    },
    entitlementBasis: input.entitlementBasis,
    expiry: input.expiry || { kind: "point-in-time", eventSeq: 0 },
  })
}

function assertCodevalancheAuthorityGrantMatchesCapability(input: {
  grant: CodevalancheAuthorityGrant | null
  capabilityId: string
}): CodevalancheAuthorityGrant | null {
  if (!isCodevalancheAuthorityGrantRequiredCapability(input.capabilityId)) return input.grant
  if (!input.grant || input.grant.capability.id !== input.capabilityId) return null
  return input.grant
}

export function authorizeCodevalancheAgentProviderRequestOrAppendDenied(input: {
  state: CodevalancheAgentRunState
  action: { capabilityId: string; providerId: string; toolCallId: string; input: unknown }
  request: CodevalancheAgentProviderRequest
  events: readonly CodevalancheAgentEvent[]
  append: (kind: "authority.denied" | "tool.failed", payload: unknown) => void
}): CodevalancheAgentProviderRequest | null {
  const authorityGrant = assertCodevalancheAuthorityGrantMatchesCapability({
    capabilityId: input.action.capabilityId,
    grant: deriveCodevalancheAuthorityGrant(input),
  })
  if (!isCodevalancheAuthorityGrantRequiredCapability(input.action.capabilityId)) return input.request
  if (authorityGrant) return { ...input.request, authorityGrant }
  input.append("authority.denied", {
    toolCallId: input.action.toolCallId,
    capabilityId: input.action.capabilityId,
    providerId: input.action.providerId,
    reason: "No replayable authority grant matched this mutating tool action.",
  })
  input.append("tool.failed", {
    toolCallId: input.action.toolCallId,
    capabilityId: input.action.capabilityId,
    providerId: input.action.providerId,
    error: {
      code: "authority.denied",
      message: "Mutating tool execution requires a replayable authority grant.",
    },
  })
  return null
}

function buildGrant(input: {
  state: Pick<CodevalancheAgentRunState, "actor" | "workspace" | "runId">
  capabilityId: string
  scope: CodevalancheAgentPermissionScope
  riskKey: string | null
  source: GrantSource
  backing: CodevalancheAuthorityGrant["backing"]
  entitlementBasis?: EntitlementBasis
  expiry: GrantExpiry
}): CodevalancheAuthorityGrant {
  if (!input.state.actor || !input.state.workspace || !input.state.runId?.trim()) {
    throw new Error("authority_grant_missing_state")
  }
  return {
    version: 1,
    runId: input.state.runId,
    actor: input.state.actor,
    workspace: input.state.workspace,
    capability: { id: input.capabilityId, scope: input.scope },
    riskKey: input.riskKey,
    source: input.source,
    backing: input.backing,
    entitlementBasis: input.entitlementBasis || { kind: "none-checked" },
    expiry: input.expiry,
  }
}

function findMatchingApprovalEvent(input: {
  action: { capabilityId: string; providerId: string; toolCallId: string }
  events: readonly CodevalancheAgentEvent[]
  riskKey: string | null
}) {
  return [...input.events].reverse().flatMap((event) => {
    if (event.kind !== "approval.granted" && event.kind !== "approval.batched") return []
    const payload = event.payload as CodevalancheAgentApprovalPayload
    if (payload.grant === "deny" || payload.capabilityId !== input.action.capabilityId || payload.providerId !== input.action.providerId) return []
    if (input.action.capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id) {
      if (
        event.kind !== "approval.granted"
        || payload.grant !== "auto"
        || payload.boundary !== "run"
        || payload.toolCallId !== input.action.toolCallId
        || !input.riskKey
        || payload.riskKey !== input.riskKey
      ) return []
      const requested = input.events.find((requestEvent) => {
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
      return requested ? [{ event, payload }] : []
    }
    if (payload.riskKey && input.riskKey && payload.riskKey !== input.riskKey) return []
    if (event.kind === "approval.granted" && payload.toolCallId !== input.action.toolCallId) return []
    return [{ event, payload }]
  })[0] || null
}

function findMatchingPolicyGrant(
  grants: readonly CodevalancheToolPolicyGrant[] | null | undefined,
  riskKey: string | null,
): CodevalancheToolPolicyGrant | null {
  return grants?.find((grant) => grant.decision === "allow" && (!riskKey || grant.key.riskKey === riskKey)) || null
}

function findMatchingPermissionSnapshot(
  state: CodevalancheAgentRunState,
  scope: CodevalancheAgentPermissionScope,
) {
  return state.permissionSnapshot.find((permission) =>
    permission.scope === scope &&
    permission.boundary === "run" &&
    (permission.grant === "auto" || permission.grant === "batch")
  ) || null
}

function mapPolicyGrantSource(source: CodevalancheToolPolicyGrant["source"]): GrantSource {
  if (source === "saved") return "saved-grant"
  if (source === "one_time" || source === "user_approved_once") return "one-time-grant"
  if (source === "project_rule") return "project-rule"
  if (source === "mode_allow") return "mode-allow"
  return "policy-auto"
}

function formatPolicyGrantRef(grant: CodevalancheToolPolicyGrant): string {
  return `${grant.source}:${grant.key.toolId}:${grant.key.riskKey}:${grant.key.boundary}`
}

function latestPriorEventSeq(events: readonly CodevalancheAgentEvent[]): number {
  return events.reduce((max, event) => Math.max(max, event.seq), 0)
}

function runStartedEventSeq(events: readonly CodevalancheAgentEvent[]): number {
  return events.find((event) => event.kind === "run.started")?.seq || latestPriorEventSeq(events)
}

function buildAuthorityRiskKey(input: {
  state: CodevalancheAgentRunState
  action: { capabilityId: string; input: unknown }
}): string | null {
  if (input.action.capabilityId === CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id || input.action.capabilityId === CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY.id) {
    const fsInput = input.action.input as { relativePath?: string | null } | undefined
    return buildCodevalancheAgentFsWriteRiskKeyForCapability({ capabilityId: input.action.capabilityId, relativePath: fsInput?.relativePath }) || null
  }
  if (input.action.capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) {
    const terminalInput = input.action.input as { command?: string | null; cwd?: string | null; shell?: string | null } | undefined
    const workspaceRoot = input.state.workspace?.rootRef.startsWith("local:") ? input.state.workspace.rootRef.slice("local:".length) : undefined
    return buildCodevalancheAgentTerminalExecRiskKey({
      command: terminalInput?.command,
      cwd: terminalInput?.cwd || workspaceRoot,
      shell: terminalInput?.shell,
      workspaceRoot,
    })
  }
  if (input.action.capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id) {
    try {
      return buildCodevalancheAgentMcpCallRiskKey(readCodevalancheAgentMcpCallInput(input.action.input))
    } catch {
      return null
    }
  }
  return null
}

function workspaceToolScope(toolName: string): CodevalancheAgentPermissionScope {
  return toolName === "run_command" ? "terminal.exec" : "fs.write"
}
