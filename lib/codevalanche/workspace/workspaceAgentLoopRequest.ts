import { z } from "zod"

import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from "./workspaceChatAttachments.ts"
import { CodevalancheWorkspaceAgentCoordinationRecoveryChoiceSchema } from "./workspaceAgentCoordinationRecovery.ts"
import { WorkspaceDemoIntakeSourceSchema, WorkspaceFigmaIntakeSourceSchema } from "./workspaceProjectIntake.ts"
import { CodevalancheStudioAgentLoopPermissionSnapshotSchema } from "./studioAgentLoopPermission.ts"
import { CodevalancheWorkspaceAgentReasoningEffortSchema } from "./schemas/reasoning-effort.ts"
import { WorkspacePromptQueueRunBindingSchema } from "./workspacePromptQueueRunBinding.ts"
import { CodevalancheModelChoiceSchema } from "./codevalancheModelChoiceSchema.ts"

// Canonical definition lives in schemas/reasoning-effort.ts (leaf module) so
// the run schema can share it without a runtime cycle; re-exported here to
// keep every existing import site stable.
export { CodevalancheWorkspaceAgentReasoningEffortSchema }

const CodevalancheWorkspaceAgentLoopRequestBaseSchema = z.object({
  intentId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
  prompt: z.string().min(1),
  displayPrompt: z.string().min(1).optional(),
  submittedAt: z.string().datetime().optional(),
  conversationId: z.string().min(1).max(96).optional(),
  modelId: z.string().optional(),
  modelChoice: CodevalancheModelChoiceSchema.optional(),
  modelRoutingMode: z.enum(["auto", "manual"]).optional(),
  reasoningEffort: CodevalancheWorkspaceAgentReasoningEffortSchema.optional(),
  mode: z.enum(["write", "evaluate", "plan", "chat"]).catch("chat").prefault("chat"),
  runChecks: z.boolean().prefault(true),
  checksExecutionMode: z.literal("e2b").optional(),
  runPreview: z.boolean().prefault(false),
  attachmentBatchId: z.string().min(1).max(96).optional(),
  attachmentIds: z.array(z.string().min(1)).max(CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT).prefault([]),
  workspaceRevision: z.string().min(1).max(128).optional(),
  coordinationRecovery: CodevalancheWorkspaceAgentCoordinationRecoveryChoiceSchema.optional(),
  selectedPath: z.string().min(1).max(260).optional(),
  demoSource: WorkspaceDemoIntakeSourceSchema.optional(),
  figmaSource: WorkspaceFigmaIntakeSourceSchema.optional(),
  studioPermission: CodevalancheStudioAgentLoopPermissionSnapshotSchema.optional(),
  orchestration: z.object({
    requested: z.literal(true),
  }).strict().optional(),
  queueClaim: WorkspacePromptQueueRunBindingSchema.optional(),
})

export const CodevalancheWorkspaceAgentLoopRequestSchema = CodevalancheWorkspaceAgentLoopRequestBaseSchema

export type CodevalancheWorkspaceAgentReasoningEffort = z.infer<
  typeof CodevalancheWorkspaceAgentReasoningEffortSchema
>
