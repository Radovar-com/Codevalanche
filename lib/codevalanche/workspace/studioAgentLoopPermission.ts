import { z } from "zod"

import type { CodevalancheStudioTechnicalApprovalCategory } from "../studio/codevalancheStudioTechnicalApprovals.ts"

export const CODEVALANCHE_STUDIO_AGENT_LOOP_PERMISSION_KIND =
  "codevalanche-studio-agent-loop-permission:v2" as const

export const CODEVALANCHE_STUDIO_AGENT_LOOP_WRITE_AUTHORIZATION_KIND =
  "codevalanche-studio-agent-loop-write-authorization:v1" as const

export const CODEVALANCHE_STUDIO_SERVER_WRITE_AUTHORITY_KIND =
  "codevalanche-studio-server-write-authority:v1" as const

export const CodevalancheStudioAgentLoopPermissionSnapshotSchema = z.object({
  kind: z.literal(CODEVALANCHE_STUDIO_AGENT_LOOP_PERMISSION_KIND),
  workspaceId: z.string().min(1).max(128),
  approvalRequestId: z.string().min(1).max(256).optional(),
}).strict()

export type CodevalancheStudioAgentLoopPermissionSnapshot = z.infer<
  typeof CodevalancheStudioAgentLoopPermissionSnapshotSchema
>

export type CodevalancheStudioAgentLoopPermissionRequiredRequest = {
  id: string
  category: CodevalancheStudioTechnicalApprovalCategory
  actionLabel: string
  detail: string
  riskLabel?: string | null
}

export type CodevalancheStudioAgentLoopWriteAuthorizationSource = "user_approved_once"

const CodevalancheStudioServerWriteAuthoritySchema = z.object({
  kind: z.literal(CODEVALANCHE_STUDIO_SERVER_WRITE_AUTHORITY_KIND),
  action: z.literal("workspace.edit"),
  tenantId: z.string().min(1).max(128),
  userId: z.string().min(1).max(256),
  actorKind: z.enum(["local_user", "remote_user"]),
  requestId: z.string().min(1).max(256),
  globalRoles: z.array(z.string().min(1).max(128)).max(32),
  projectRoles: z.array(z.string().min(1).max(128)).max(32),
  validUntil: z.string().min(1).max(128),
}).strict()

export type CodevalancheStudioServerWriteAuthority = z.infer<
  typeof CodevalancheStudioServerWriteAuthoritySchema
>

export const CodevalancheWorkspaceAgentLoopWriteAuthorizationSchema = z.object({
  kind: z.literal(CODEVALANCHE_STUDIO_AGENT_LOOP_WRITE_AUTHORIZATION_KIND),
  workspaceId: z.string().min(1).max(128),
  category: z.literal("workspace_file_edits"),
  source: z.literal("user_approved_once"),
  permissionRef: z.string().min(1).max(512),
  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  intentId: z.string().min(1).max(256).optional(),
  requiresHumanReview: z.boolean(),
  reason: z.string().min(1).max(1000),
  serverAuthority: CodevalancheStudioServerWriteAuthoritySchema,
}).strict()

export type CodevalancheWorkspaceAgentLoopWriteAuthorization = z.infer<
  typeof CodevalancheWorkspaceAgentLoopWriteAuthorizationSchema
>
