import type { CodevalancheAgentPermissionBoundary } from "./codevalancheAgentPlatformKernel.ts"

export const CODEVALANCHE_TOOL_POLICY_DECISION_STATUSES = [
  "allowed",
  "requiresApproval",
  "denied",
  "needsSecret",
  "blockedByPolicy",
] as const

export type CodevalancheToolPolicyDecisionStatus = (typeof CODEVALANCHE_TOOL_POLICY_DECISION_STATUSES)[number]
export type CodevalancheToolPolicyPermissionMode = "ask" | "edit" | "plan" | "full"
export type CodevalancheToolPolicyGrantDecision = "allow" | "deny"
export type CodevalancheToolPolicyGrantSource =
  | "one_time"
  | "saved"
  | "project_rule"
  | "mode_allow"
  | "user_approved_once"
  | "policy"

export type CodevalancheToolGrantKey = {
  toolId: string
  riskKey: string
  workspaceHash: string
  actorId: string
  boundary: CodevalancheAgentPermissionBoundary
}

export type CodevalancheToolPolicyGrant = {
  key: CodevalancheToolGrantKey
  decision: CodevalancheToolPolicyGrantDecision
  source: CodevalancheToolPolicyGrantSource
  reason?: string
}

export type CodevalancheToolPolicyApprovalTuning = {
  requireExplicitGrantForAllowedModes?: boolean | null
}

export type CodevalancheToolRedactionPolicy = {
  level: "standard" | "sensitive" | "secret"
  redactInputs: boolean
  redactOutputs: boolean
  evidence: "metadata_only" | "redacted_summary"
}

export type CodevalancheToolEnvironmentCapability = {
  available?: boolean
  unavailableReason?: string
  requiresSecret?: boolean
  missingSecret?: boolean
  secretRef?: string | null
  policyBlocked?: boolean
  policyReason?: string
}

export type CodevalancheToolPolicyResolverInput = {
  actor?: {
    id?: string | null
    kind?: string | null
  } | null
  session?: {
    id?: string | null
    accountId?: string | null
    signedIn?: boolean | null
  } | null
  workspace?: {
    id?: string | null
    rootRef?: string | null
    rootPath?: string | null
    workspaceHash?: string | null
  } | null
  conversation?: {
    id?: string | null
  } | null
  run?: {
    id?: string | null
  } | null
  toolId: string
  riskKey?: string | null
  permissionMode?: unknown
  approvalTuning?: CodevalancheToolPolicyApprovalTuning | null
  savedGrants?: readonly CodevalancheToolPolicyGrant[] | null
  oneTimeGrants?: readonly CodevalancheToolPolicyGrant[] | null
  environment?: CodevalancheToolEnvironmentCapability | null
}

export type CodevalancheToolPolicyEvidenceMetadata = {
  event: "tool.policy.decision"
  decision: CodevalancheToolPolicyDecisionStatus
  reasonCode: string
  toolId: string
  riskKey: string
  boundary: CodevalancheAgentPermissionBoundary
  actorId: string
  actorKind?: string
  sessionId?: string
  accountId?: string
  signedIn?: boolean
  workspaceId?: string
  workspaceHash: string
  conversationId?: string
  runId?: string
  permissionMode: CodevalancheToolPolicyPermissionMode
  environment: {
    available: boolean
    reason?: string
    requiresSecret: boolean
    policyBlocked: boolean
  }
  matchedGrant?: {
    source: CodevalancheToolPolicyGrantSource
    decision: CodevalancheToolPolicyGrantDecision
    boundary: CodevalancheAgentPermissionBoundary
  }
}

export type CodevalancheToolPolicyDecision = {
  status: CodevalancheToolPolicyDecisionStatus
  toolGrantKey: CodevalancheToolGrantKey
  boundary: CodevalancheAgentPermissionBoundary
  reason: string
  reasonCode: string
  redactionPolicy: CodevalancheToolRedactionPolicy
  evidence: CodevalancheToolPolicyEvidenceMetadata
}

type CodevalancheToolModePolicy = "allowed" | "requiresApproval" | "blockedByPolicy"

export type CodevalancheToolPolicyDescriptor = {
  canonicalToolId: string
  aliases: readonly string[]
  label: string
  defaultBoundary: CodevalancheAgentPermissionBoundary
  availableByDefault: boolean
  unavailableReason?: string
  redactionPolicy: CodevalancheToolRedactionPolicy
  modePolicy: Record<CodevalancheToolPolicyPermissionMode, CodevalancheToolModePolicy>
  reasons: Record<CodevalancheToolModePolicy, string>
}
