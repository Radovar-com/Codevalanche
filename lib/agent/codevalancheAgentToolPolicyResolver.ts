import type { CodevalancheAgentPermissionBoundary } from "./codevalancheAgentPlatformKernel.ts"
import {
  CODEVALANCHE_TOOL_POLICY_DESCRIPTORS,
  STANDARD_REDACTION,
} from "./codevalancheAgentToolPolicyCatalog.ts"
import type {
  CodevalancheToolGrantKey,
  CodevalancheToolPolicyApprovalTuning,
  CodevalancheToolPolicyDecision,
  CodevalancheToolPolicyDecisionStatus,
  CodevalancheToolPolicyDescriptor,
  CodevalancheToolPolicyGrant,
  CodevalancheToolPolicyGrantDecision,
  CodevalancheToolPolicyPermissionMode,
  CodevalancheToolPolicyResolverInput,
  CodevalancheToolRedactionPolicy,
} from "./codevalancheAgentToolPolicyTypes.ts"

export { CODEVALANCHE_TOOL_POLICY_DECISION_STATUSES } from "./codevalancheAgentToolPolicyTypes.ts"
export type {
  CodevalancheToolEnvironmentCapability,
  CodevalancheToolGrantKey,
  CodevalancheToolPolicyDecision,
  CodevalancheToolPolicyDecisionStatus,
  CodevalancheToolPolicyEvidenceMetadata,
  CodevalancheToolPolicyGrant,
  CodevalancheToolPolicyGrantDecision,
  CodevalancheToolPolicyGrantSource,
  CodevalancheToolPolicyPermissionMode,
  CodevalancheToolPolicyResolverInput,
  CodevalancheToolRedactionPolicy,
} from "./codevalancheAgentToolPolicyTypes.ts"

export function resolveCodevalancheToolPolicyDecision(
  input: CodevalancheToolPolicyResolverInput,
): CodevalancheToolPolicyDecision {
  const descriptor = findCodevalancheToolPolicyDescriptor(input.toolId)
  const permissionMode = normalizeCodevalancheToolPolicyPermissionMode(input.permissionMode)
  const approvalTuning = normalizeCodevalancheToolPolicyApprovalTuning(input.approvalTuning)
  const fallbackToolId = normalizeCodevalancheToolPolicyToolId(input.toolId)
  const baseKey = buildCodevalancheToolGrantKey({
    ...input,
    toolId: descriptor?.canonicalToolId || fallbackToolId,
    boundary: descriptor?.defaultBoundary || "run",
  })
  const redactionPolicy = descriptor?.redactionPolicy || STANDARD_REDACTION

  if (!descriptor) {
    return buildCodevalancheToolPolicyDecision({
      input,
      status: "denied",
      toolGrantKey: baseKey,
      permissionMode,
      redactionPolicy,
      reason: "Tool is not registered in the Codevalanche tool policy resolver.",
      reasonCode: "unknown_tool",
      environmentAvailable: false,
    })
  }

  const environment = input.environment || {}
  if (environment.policyBlocked === true) {
    return buildCodevalancheToolPolicyDecision({
      input,
      status: "blockedByPolicy",
      toolGrantKey: baseKey,
      permissionMode,
      redactionPolicy,
      reason: environment.policyReason || `${descriptor.label} is blocked by policy.`,
      reasonCode: "environment_policy_blocked",
      environmentAvailable: environment.available !== false,
    })
  }

  if (environment.requiresSecret === true || environment.missingSecret === true) {
    return buildCodevalancheToolPolicyDecision({
      input,
      status: "needsSecret",
      toolGrantKey: baseKey,
      permissionMode,
      redactionPolicy,
      reason: environment.secretRef
        ? `${descriptor.label} needs access to ${environment.secretRef} before it can run.`
        : `${descriptor.label} needs a configured secret before it can run.`,
      reasonCode: "missing_secret",
      environmentAvailable: environment.available !== false,
    })
  }

  const environmentAvailable = environment.available ?? descriptor.availableByDefault
  if (environmentAvailable === false) {
    return buildCodevalancheToolPolicyDecision({
      input,
      status: "denied",
      toolGrantKey: baseKey,
      permissionMode,
      redactionPolicy,
      reason: environment.unavailableReason || descriptor.unavailableReason || `${descriptor.label} is unavailable.`,
      reasonCode: "environment_unavailable",
      environmentAvailable: false,
    })
  }

  const modePolicy = descriptor.modePolicy[permissionMode]
  if (modePolicy === "blockedByPolicy") {
    return buildCodevalancheToolPolicyDecision({
      input,
      status: "blockedByPolicy",
      toolGrantKey: baseKey,
      permissionMode,
      redactionPolicy,
      reason: descriptor.reasons.blockedByPolicy,
      reasonCode: "permission_mode_blocked",
      environmentAvailable,
    })
  }

  const deniedGrant = findMatchingCodevalancheToolPolicyGrant(
    [...(input.oneTimeGrants || []), ...(input.savedGrants || [])],
    baseKey,
    "deny",
  )
  if (deniedGrant) {
    return buildCodevalancheToolPolicyDecision({
      input,
      status: "denied",
      toolGrantKey: materializeCodevalancheToolGrantKey(baseKey, deniedGrant.key),
      permissionMode,
      redactionPolicy,
      reason: deniedGrant.reason || `${descriptor.label} was denied by a policy grant.`,
      reasonCode: "grant_denied",
      environmentAvailable,
      matchedGrant: deniedGrant,
    })
  }

  const oneTimeGrant = findMatchingCodevalancheToolPolicyGrant(input.oneTimeGrants || [], baseKey, "allow")
  if (oneTimeGrant) {
    return buildCodevalancheToolPolicyDecision({
      input,
      status: "allowed",
      toolGrantKey: materializeCodevalancheToolGrantKey(baseKey, oneTimeGrant.key),
      permissionMode,
      redactionPolicy,
      reason: oneTimeGrant.reason || `${descriptor.label} is allowed by a one-time grant.`,
      reasonCode: "one_time_grant_allowed",
      environmentAvailable,
      matchedGrant: oneTimeGrant,
    })
  }

  const savedGrant = findMatchingCodevalancheToolPolicyGrant(input.savedGrants || [], baseKey, "allow")
  if (savedGrant) {
    return buildCodevalancheToolPolicyDecision({
      input,
      status: "allowed",
      toolGrantKey: materializeCodevalancheToolGrantKey(baseKey, savedGrant.key),
      permissionMode,
      redactionPolicy,
      reason: savedGrant.reason || `${descriptor.label} is allowed by a saved grant.`,
      reasonCode: "saved_grant_allowed",
      environmentAvailable,
      matchedGrant: savedGrant,
    })
  }

  if (modePolicy === "allowed" && shouldRequireExplicitGrantForAllowedMode({ descriptor, approvalTuning })) {
    return buildCodevalancheToolPolicyDecision({
      input,
      status: "requiresApproval",
      toolGrantKey: baseKey,
      permissionMode,
      redactionPolicy,
      reason: descriptor.reasons.requiresApproval,
      reasonCode: "explicit_grant_required",
      environmentAvailable,
    })
  }

  if (modePolicy === "allowed") {
    return buildCodevalancheToolPolicyDecision({
      input,
      status: "allowed",
      toolGrantKey: baseKey,
      permissionMode,
      redactionPolicy,
      reason: descriptor.reasons.allowed,
      reasonCode: "permission_mode_allowed",
      environmentAvailable,
    })
  }

  return buildCodevalancheToolPolicyDecision({
    input,
    status: "requiresApproval",
    toolGrantKey: baseKey,
    permissionMode,
    redactionPolicy,
    reason: descriptor.reasons.requiresApproval,
    reasonCode: "approval_required",
    environmentAvailable,
  })
}

export function buildCodevalancheToolGrantKey(input: {
  actor?: CodevalancheToolPolicyResolverInput["actor"]
  session?: CodevalancheToolPolicyResolverInput["session"]
  workspace?: CodevalancheToolPolicyResolverInput["workspace"]
  toolId: string
  riskKey?: string | null
  boundary: CodevalancheAgentPermissionBoundary
}): CodevalancheToolGrantKey {
  return {
    toolId: normalizeCodevalancheToolPolicyToolId(input.toolId),
    riskKey: normalizeCodevalancheToolPolicyRiskKey(input.riskKey),
    workspaceHash: normalizeCodevalancheToolPolicyWorkspaceHash(input.workspace),
    actorId: normalizeCodevalancheToolPolicyActorId(input.actor, input.session),
    boundary: input.boundary,
  }
}

export function normalizeCodevalancheToolPolicyPermissionMode(value: unknown): CodevalancheToolPolicyPermissionMode {
  return value === "edit" || value === "plan" || value === "full" ? value : "ask"
}

function normalizeCodevalancheToolPolicyToolId(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, ".")
  const descriptor = findCodevalancheToolPolicyDescriptorByAlias(normalized)
  return descriptor?.canonicalToolId || normalized || "unknown"
}

function normalizeCodevalancheToolPolicyApprovalTuning(
  value: CodevalancheToolPolicyResolverInput["approvalTuning"],
): CodevalancheToolPolicyApprovalTuning {
  return {
    requireExplicitGrantForAllowedModes: value?.requireExplicitGrantForAllowedModes === true,
  }
}

function shouldRequireExplicitGrantForAllowedMode(input: {
  descriptor: CodevalancheToolPolicyDescriptor
  approvalTuning: CodevalancheToolPolicyApprovalTuning
}): boolean {
  if (input.approvalTuning.requireExplicitGrantForAllowedModes !== true) return false
  return input.descriptor.canonicalToolId !== "local-model.invoke"
}

function buildCodevalancheToolPolicyDecision(input: {
  input: CodevalancheToolPolicyResolverInput
  status: CodevalancheToolPolicyDecisionStatus
  toolGrantKey: CodevalancheToolGrantKey
  permissionMode: CodevalancheToolPolicyPermissionMode
  redactionPolicy: CodevalancheToolRedactionPolicy
  reason: string
  reasonCode: string
  environmentAvailable: boolean
  matchedGrant?: CodevalancheToolPolicyGrant
}): CodevalancheToolPolicyDecision {
  const environment = input.input.environment || {}
  const actorKind = input.input.actor?.kind?.trim()
  const sessionId = input.input.session?.id?.trim()
  const accountId = input.input.session?.accountId?.trim()
  const workspaceId = input.input.workspace?.id?.trim()
  const conversationId = input.input.conversation?.id?.trim()
  const runId = input.input.run?.id?.trim()
  return {
    status: input.status,
    toolGrantKey: input.toolGrantKey,
    boundary: input.toolGrantKey.boundary,
    reason: input.reason,
    reasonCode: input.reasonCode,
    redactionPolicy: { ...input.redactionPolicy },
    evidence: {
      event: "tool.policy.decision",
      decision: input.status,
      reasonCode: input.reasonCode,
      toolId: input.toolGrantKey.toolId,
      riskKey: input.toolGrantKey.riskKey,
      boundary: input.toolGrantKey.boundary,
      actorId: input.toolGrantKey.actorId,
      ...(actorKind ? { actorKind } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(accountId ? { accountId } : {}),
      ...(typeof input.input.session?.signedIn === "boolean" ? { signedIn: input.input.session.signedIn } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      workspaceHash: input.toolGrantKey.workspaceHash,
      ...(conversationId ? { conversationId } : {}),
      ...(runId ? { runId } : {}),
      permissionMode: input.permissionMode,
      environment: {
        available: input.environmentAvailable,
        ...(environment.unavailableReason ? { reason: environment.unavailableReason } : {}),
        requiresSecret: environment.requiresSecret === true || environment.missingSecret === true,
        policyBlocked: environment.policyBlocked === true,
      },
      ...(input.matchedGrant
        ? {
            matchedGrant: {
              source: input.matchedGrant.source,
              decision: input.matchedGrant.decision,
              boundary: input.matchedGrant.key.boundary,
            },
          }
        : {}),
    },
  }
}

function findCodevalancheToolPolicyDescriptor(toolId: string): CodevalancheToolPolicyDescriptor | null {
  return findCodevalancheToolPolicyDescriptorByAlias(toolId.trim().toLowerCase()) || null
}

function findCodevalancheToolPolicyDescriptorByAlias(toolId: string): CodevalancheToolPolicyDescriptor | null {
  return CODEVALANCHE_TOOL_POLICY_DESCRIPTORS.find((descriptor) =>
    descriptor.canonicalToolId === toolId || descriptor.aliases.includes(toolId)
  ) || null
}

function findMatchingCodevalancheToolPolicyGrant(
  grants: readonly CodevalancheToolPolicyGrant[],
  key: CodevalancheToolGrantKey,
  decision: CodevalancheToolPolicyGrantDecision,
): CodevalancheToolPolicyGrant | null {
  return grants.find((grant) =>
    grant.decision === decision &&
    matchesGrantKeyValue(grant.key.toolId, key.toolId) &&
    matchesGrantKeyValue(grant.key.riskKey, key.riskKey) &&
    matchesGrantKeyValue(grant.key.actorId, key.actorId) &&
    matchesGrantKeyValue(grant.key.workspaceHash, key.workspaceHash) &&
    grant.key.boundary === key.boundary
  ) || null
}

function materializeCodevalancheToolGrantKey(
  current: CodevalancheToolGrantKey,
  grantKey: CodevalancheToolGrantKey,
): CodevalancheToolGrantKey {
  return {
    toolId: current.toolId,
    riskKey: grantKey.riskKey === "*" ? current.riskKey : grantKey.riskKey,
    workspaceHash: grantKey.workspaceHash === "*" ? current.workspaceHash : grantKey.workspaceHash,
    actorId: grantKey.actorId === "*" ? current.actorId : grantKey.actorId,
    boundary: grantKey.boundary,
  }
}

function matchesGrantKeyValue(grantValue: string, currentValue: string): boolean {
  return grantValue === "*" || grantValue === currentValue
}

function normalizeCodevalancheToolPolicyRiskKey(value: string | null | undefined): string {
  const normalized = value?.trim().replace(/\s+/g, " ")
  return normalized ? normalized.slice(0, 512) : "default"
}

function normalizeCodevalancheToolPolicyActorId(
  actor: CodevalancheToolPolicyResolverInput["actor"],
  session: CodevalancheToolPolicyResolverInput["session"],
): string {
  return actor?.id?.trim() || session?.accountId?.trim() || "local-user"
}

function normalizeCodevalancheToolPolicyWorkspaceHash(
  workspace: CodevalancheToolPolicyResolverInput["workspace"],
): string {
  const existing = workspace?.workspaceHash?.trim()
  if (existing) return existing
  const workspaceRef = workspace?.id?.trim() || workspace?.rootRef?.trim() || workspace?.rootPath?.trim() || "workspace:unknown"
  return `w_${fnv1a32(workspaceRef)}`
}

function fnv1a32(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}
