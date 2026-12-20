import { buildCodevalancheToolGrantKey, type CodevalancheToolEnvironmentCapability, type CodevalancheToolPolicyDecisionStatus, type CodevalancheToolPolicyPermissionMode, type CodevalancheToolPolicyResolverInput, type CodevalancheToolRedactionPolicy } from "./codevalancheAgentToolPolicyResolver.ts";
import type { CodevalancheAgentCapabilityRisk, CodevalancheAgentPermissionBoundary } from "./codevalancheAgentPlatformKernel.ts";
import { CODEVALANCHE_AGENT_MCP_NO_SERVER_REASON } from "./codevalancheAgentMcpAvailability.ts";
import { CODEVALANCHE_TOOL_POLICY_DESCRIPTORS } from "./codevalancheAgentToolPolicyCatalog.ts";

type CodevalancheToolHostCategory =
  | "filesystem"
  | "terminal"
  | "remote"
  | "browser"
  | "diff"
  | "model"
  | "mcp"
  | "ssh"
  | "computer_use"

export type CodevalancheToolApprovalPolicy = {
  defaultDecision: CodevalancheToolPolicyDecisionStatus
  grantBoundary: CodevalancheAgentPermissionBoundary
  allowSilentAutoApproval: boolean
  modeOverrides: Partial<Record<CodevalancheToolPolicyPermissionMode, CodevalancheToolPolicyDecisionStatus>>
}

type CodevalancheToolOutputShape = {
  kind: "json" | "stream" | "binary" | "diff" | "none"
  schema: string
  carriesLocations: boolean
}

type CodevalancheToolAvailability = {
  status: "available" | "unavailable"
  reason?: string
}

export type CodevalancheToolEvidenceMetadataMapping = {
  policyEvent: "tool.policy.decision"
  includeGrantKey: boolean
  metadataFields: readonly [
    "toolId",
    "category",
    "risk",
    "permissionScopes",
    "approvalPolicy",
    "availability",
    "outputShape",
  ]
}

export type CodevalancheToolDescriptor = {
  toolId: string
  resolverToolId: string
  category: CodevalancheToolHostCategory
  risk: CodevalancheAgentCapabilityRisk
  permissionScopes: readonly string[]
  approvalPolicy: CodevalancheToolApprovalPolicy
  redactionPolicy: CodevalancheToolRedactionPolicy
  outputShape: CodevalancheToolOutputShape
  availability: CodevalancheToolAvailability
  evidenceMetadata: CodevalancheToolEvidenceMetadataMapping
  defaultRiskKey: string
}

export type CodevalancheToolHostRegistry = {
  list(): readonly CodevalancheToolDescriptor[]
  get(toolId: string): CodevalancheToolDescriptor | null
  require(toolId: string): CodevalancheToolDescriptor
}

export type CodevalancheToolDescriptorResolverContext = Omit<
  CodevalancheToolPolicyResolverInput,
  "toolId" | "riskKey" | "environment"
> & {
  riskKey?: string | null
  environment?: CodevalancheToolEnvironmentCapability | null
}

const TOOL_EVIDENCE_METADATA_FIELDS = [
  "toolId",
  "category",
  "risk",
  "permissionScopes",
  "approvalPolicy",
  "availability",
  "outputShape",
] as const

const STANDARD_REDACTION: CodevalancheToolRedactionPolicy = {
  level: "standard",
  redactInputs: false,
  redactOutputs: false,
  evidence: "redacted_summary",
}

const SENSITIVE_REDACTION: CodevalancheToolRedactionPolicy = {
  level: "sensitive",
  redactInputs: true,
  redactOutputs: true,
  evidence: "metadata_only",
}

const SECRET_REDACTION: CodevalancheToolRedactionPolicy = {
  level: "secret",
  redactInputs: true,
  redactOutputs: true,
  evidence: "metadata_only",
}

const AVAILABLE: CodevalancheToolAvailability = { status: "available" }

/**
 * Audit SEC-13 (26 Sep 2026): the decisions are READ from the policy catalog,
 * the table the resolver enforces (`descriptor.modePolicy[permissionMode]`).
 * They used to be spelled out here a second time, read by nothing, and six
 * tools disagreed: `remote.execute`/`external-agent.run` said `allowed` in
 * edit mode where the resolver requires approval. Only the grant boundary and
 * the silent-approval flag are this registry's own.
 */
function approvalPolicy(resolverToolId: string, input: {
  grantBoundary: CodevalancheAgentPermissionBoundary
  allowSilentAutoApproval?: boolean
}): CodevalancheToolApprovalPolicy {
  const enforced = CODEVALANCHE_TOOL_POLICY_DESCRIPTORS.find((descriptor) =>
    descriptor.canonicalToolId === resolverToolId || descriptor.aliases.includes(resolverToolId))
  if (!enforced) throw new Error(`codevalanche_tool_policy_descriptor_missing:${resolverToolId}`)
  return {
    defaultDecision: enforced.modePolicy.ask,
    grantBoundary: input.grantBoundary,
    allowSilentAutoApproval: input.allowSilentAutoApproval === true,
    modeOverrides: { edit: enforced.modePolicy.edit, plan: enforced.modePolicy.plan, full: enforced.modePolicy.full },
  }
}

function evidenceMetadata(): CodevalancheToolEvidenceMetadataMapping {
  return {
    policyEvent: "tool.policy.decision",
    includeGrantKey: true,
    metadataFields: TOOL_EVIDENCE_METADATA_FIELDS,
  }
}

export const CODEVALANCHE_TOOL_DESCRIPTORS = [
  {
    toolId: "fs.write",
    resolverToolId: "fs.write",
    category: "filesystem",
    risk: "high",
    permissionScopes: ["fs.write"],
    approvalPolicy: approvalPolicy("fs.write", {
      grantBoundary: "workspace",
    }),
    redactionPolicy: SENSITIVE_REDACTION,
    outputShape: { kind: "json", schema: "CodevalancheAgentFsWriteFileOutput | CodevalancheAgentFsEditFileOutput", carriesLocations: true },
    availability: AVAILABLE,
    evidenceMetadata: evidenceMetadata(),
    defaultRiskKey: "workspace-write",
  },
  {
    toolId: "terminal.exec",
    resolverToolId: "terminal.exec",
    category: "terminal",
    risk: "critical",
    permissionScopes: ["terminal.exec"],
    approvalPolicy: approvalPolicy("terminal.exec", {
      grantBoundary: "run",
    }),
    redactionPolicy: SECRET_REDACTION,
    outputShape: { kind: "stream", schema: "CodevalancheAgentTerminalExecOutput", carriesLocations: false },
    availability: AVAILABLE,
    evidenceMetadata: evidenceMetadata(),
    defaultRiskKey: "terminal-command",
  },
  {
    toolId: "remote.execute",
    resolverToolId: "remote.execute",
    category: "remote",
    risk: "critical",
    permissionScopes: ["remote.execute"],
    approvalPolicy: approvalPolicy("remote.execute", {
      grantBoundary: "provider",
    }),
    redactionPolicy: SECRET_REDACTION,
    outputShape: { kind: "stream", schema: "CodevalancheAgentExternalAgentRunOutput", carriesLocations: true },
    availability: AVAILABLE,
    evidenceMetadata: evidenceMetadata(),
    defaultRiskKey: "remote-execute",
  },
  {
    toolId: "browser-preview.start",
    resolverToolId: "browser-preview",
    category: "browser",
    risk: "medium",
    permissionScopes: ["preview", "browser"],
    approvalPolicy: approvalPolicy("browser-preview", {
      grantBoundary: "workspace",
    }),
    redactionPolicy: STANDARD_REDACTION,
    outputShape: { kind: "json", schema: "CodevalancheWorkspacePreviewSession", carriesLocations: false },
    availability: AVAILABLE,
    evidenceMetadata: evidenceMetadata(),
    defaultRiskKey: "start",
  },
  {
    toolId: "browser.screenshot",
    resolverToolId: "screenshot",
    category: "browser",
    risk: "medium",
    permissionScopes: ["browser"],
    approvalPolicy: approvalPolicy("screenshot", {
      grantBoundary: "run",
    }),
    redactionPolicy: SENSITIVE_REDACTION,
    outputShape: { kind: "binary", schema: "image/png", carriesLocations: false },
    availability: AVAILABLE,
    evidenceMetadata: evidenceMetadata(),
    defaultRiskKey: "trusted-target-screenshot",
  },
  {
    toolId: "external-diff.apply",
    resolverToolId: "external-diff",
    category: "diff",
    risk: "high",
    permissionScopes: ["fs.write", "git.write"],
    approvalPolicy: approvalPolicy("external-diff", {
      grantBoundary: "run",
    }),
    redactionPolicy: SENSITIVE_REDACTION,
    outputShape: { kind: "json", schema: "CodevalancheAgentExternalDiffDecidedPayload", carriesLocations: true },
    availability: AVAILABLE,
    evidenceMetadata: evidenceMetadata(),
    defaultRiskKey: "external-diff",
  },
  {
    toolId: "external-agent.run",
    resolverToolId: "remote.execute",
    category: "remote",
    risk: "critical",
    permissionScopes: ["remote.execute"],
    approvalPolicy: approvalPolicy("remote.execute", {
      grantBoundary: "provider",
    }),
    redactionPolicy: SECRET_REDACTION,
    outputShape: { kind: "diff", schema: "CodevalancheAgentExternalAgentRunOutput", carriesLocations: true },
    availability: AVAILABLE,
    evidenceMetadata: evidenceMetadata(),
    defaultRiskKey: "external-agent",
  },
  {
    toolId: "mcp.search",
    resolverToolId: "mcp.search",
    category: "mcp",
    risk: "medium",
    permissionScopes: ["plugin.execute"],
    approvalPolicy: approvalPolicy("mcp.search", {
      grantBoundary: "run",
    }),
    redactionPolicy: SECRET_REDACTION,
    outputShape: { kind: "json", schema: "CodevalancheAgentMcpSearchResult", carriesLocations: false },
    // Static fail-closed default only; live truth comes from
    // resolveCodevalancheAgentMcpAvailability (enabled server count).
    availability: { status: "unavailable", reason: CODEVALANCHE_AGENT_MCP_NO_SERVER_REASON },
    evidenceMetadata: evidenceMetadata(),
    defaultRiskKey: "mcp-discovery",
  },
  {
    toolId: "mcp.call",
    resolverToolId: "mcp.call",
    category: "mcp",
    risk: "critical",
    permissionScopes: ["plugin.execute"],
    approvalPolicy: approvalPolicy("mcp.call", {
      grantBoundary: "run",
    }),
    redactionPolicy: SECRET_REDACTION,
    outputShape: { kind: "json", schema: "McpCallToolResult", carriesLocations: true },
    // Static fail-closed default only; live truth comes from
    // resolveCodevalancheAgentMcpAvailability (enabled server count).
    availability: { status: "unavailable", reason: CODEVALANCHE_AGENT_MCP_NO_SERVER_REASON },
    evidenceMetadata: evidenceMetadata(),
    defaultRiskKey: "mcp.call:invalid",
  },
  {
    toolId: "ssh.exec",
    resolverToolId: "ssh.exec",
    category: "ssh",
    risk: "critical",
    permissionScopes: ["remote.execute"],
    approvalPolicy: approvalPolicy("ssh.exec", {
      grantBoundary: "provider",
    }),
    redactionPolicy: SECRET_REDACTION,
    outputShape: { kind: "stream", schema: "SshExecResult", carriesLocations: false },
    availability: { status: "unavailable", reason: "SSH execution is not implemented in this build." },
    evidenceMetadata: evidenceMetadata(),
    defaultRiskKey: "ssh-exec",
  },
  {
    toolId: "computer-use.action",
    resolverToolId: "computer-use",
    category: "computer_use",
    risk: "critical",
    permissionScopes: ["computer.use"],
    approvalPolicy: approvalPolicy("computer-use", {
      grantBoundary: "global",
    }),
    redactionPolicy: SECRET_REDACTION,
    outputShape: { kind: "json", schema: "ComputerUseActionResult", carriesLocations: false },
    availability: { status: "unavailable", reason: "Computer-use control is not implemented in this build." },
    evidenceMetadata: evidenceMetadata(),
    defaultRiskKey: "computer-use",
  },
] as const satisfies readonly CodevalancheToolDescriptor[]

export function createCodevalancheToolHostRegistry(
  descriptors: readonly CodevalancheToolDescriptor[] = CODEVALANCHE_TOOL_DESCRIPTORS,
): CodevalancheToolHostRegistry {
  const byToolId = new Map<string, CodevalancheToolDescriptor>()
  for (const descriptor of descriptors) {
    if (byToolId.has(descriptor.toolId)) {
      throw new Error(`duplicate_tool_descriptor:${descriptor.toolId}`)
    }
    byToolId.set(descriptor.toolId, descriptor)
  }
  return {
    list() {
      return descriptors
    },
    get(toolId) {
      return byToolId.get(toolId) || null
    },
    require(toolId) {
      const descriptor = byToolId.get(toolId)
      if (!descriptor) throw new Error(`unknown_tool_descriptor:${toolId}`)
      return descriptor
    },
  }
}

export const CODEVALANCHE_TOOL_HOST_REGISTRY = createCodevalancheToolHostRegistry()

export function buildCodevalancheToolPolicyResolverInputFromDescriptor(
  descriptor: CodevalancheToolDescriptor,
  context: CodevalancheToolDescriptorResolverContext,
): CodevalancheToolPolicyResolverInput {
  const descriptorAvailable = descriptor.availability.status === "available"
  const environment: CodevalancheToolEnvironmentCapability = {
    ...(context.environment || {}),
    available: descriptorAvailable ? context.environment?.available ?? true : false,
    ...(!descriptorAvailable && descriptor.availability.reason
      ? { unavailableReason: descriptor.availability.reason }
      : {}),
  }
  return {
    ...context,
    toolId: descriptor.resolverToolId,
    riskKey: context.riskKey || descriptor.defaultRiskKey,
    environment,
  }
}

export function buildCodevalancheToolGrantKeyForDescriptor(
  descriptor: CodevalancheToolDescriptor,
  context: Pick<CodevalancheToolDescriptorResolverContext, "actor" | "session" | "workspace" | "riskKey">,
) {
  return buildCodevalancheToolGrantKey({
    actor: context.actor,
    session: context.session,
    workspace: context.workspace,
    toolId: descriptor.resolverToolId,
    riskKey: context.riskKey || descriptor.defaultRiskKey,
    boundary: descriptor.approvalPolicy.grantBoundary,
  })
}
