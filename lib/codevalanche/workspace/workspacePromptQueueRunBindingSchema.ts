import { CodevalancheComposerExecutionContextSchema } from "./workspaceExecutionContextSchema.ts"
import { CODEVALANCHE_ZCODE_NATIVE_MODES } from "../../ai/providers/zcodeSubscriptionContract.ts"
import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID, isCodevalancheGeminiApprovalModeId } from "../../ai/codevalancheNativePermissionContract.ts"
import { z } from "zod"

import { CodevalancheWorkspaceAgentReasoningEffortSchema } from "./schemas/codevalancheReasoningEffortSchema.ts"
import { CodevalancheModelChoiceSchema, CodevalancheAgentDefaultChoiceSchema } from "./codevalancheModelChoiceSchema.ts"
import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from "./schemas/chatAttachmentLimitContract.ts"

/**
 * One cap, one source: the durable queue must bind exactly what storage
 * accepted and what the direct execution door admits.
 */
const WORKSPACE_PROMPT_QUEUE_PROVIDER_ATTACHMENT_MAX_COUNT =
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT

const WorkspacePromptQueueNativeParameterSchema = z.object({
  name: z.string().min(1).max(128),
  value: z.string().min(1).max(256),
}).strict()

const WorkspacePromptQueueAttachmentIdSchema = z.string()
  .regex(/^[A-Za-z0-9_-]{1,96}$/)

export const WorkspacePromptQueueRunBindingSchema = z.object({
  rowId: z.string().regex(/^pqr_[A-Za-z0-9_-]+$/),
  claimantId: z.string().min(1).max(200),
  claimId: z.string().min(1).max(200),
  snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

export type WorkspacePromptQueueRunBinding = z.infer<
  typeof WorkspacePromptQueueRunBindingSchema
>

/**
 * Preserve the exact native selection across queue persistence and restart.
 * This schema validates DTO identity, not current execution policy: Codex and
 * Claude names are ratified against the fresh native catalog at admission.
 * A mismatched native value, an unknown ZCode mode or a Gemini CLI value that
 * could be taken for a flag refuses rather than being repaired into a
 * different selection.
 */
const WorkspacePromptQueueNativePermissionSchema = z.discriminatedUnion("contractId", [
  z.object({ contractId: z.literal("codex"), value: z.string().min(1).max(256), native: z.object({ permissions: z.string().min(1).max(256) }).strict() }).strict(),
  z.object({ contractId: z.literal("claude-code"), value: z.string().min(1).max(256), native: z.object({ permissionMode: z.string().min(1).max(256) }).strict() }).strict(),
  z.object({ contractId: z.literal("zcode"), value: z.string().min(1).max(256), native: z.object({ mode: z.string().min(1).max(256) }).strict() }).strict(),
  // Owner, 11 Oct 2026: Gemini CLI's own `--approval-mode` choice, or nothing picked.
  z.object({ contractId: z.literal("gemini-cli"), value: z.string().min(1).max(256), native: z.object({ approvalMode: z.string().min(1).max(256) }).strict() }).strict(),
]).refine(value => value.value === value.value.trim() && (value.contractId === "codex" ? value.native.permissions === value.value : value.contractId === "claude-code" ? value.native.permissionMode === value.value : value.contractId === "gemini-cli" ? value.native.approvalMode === value.value && (isCodevalancheGeminiApprovalModeId(value.value) || value.value === CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID) : value.native.mode === value.value && (CODEVALANCHE_ZCODE_NATIVE_MODES.includes(value.value as never) || value.value === CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID)), "Invalid native permission identity") // #54 (owner, 11 Oct 2026): ZCode's and Gemini CLI's own mode, too

const WorkspacePromptQueueSkillsSchema = z.object({
  providerId: z.enum(["codex", "anthropic-cli"]),
  harnessId: z.enum(["codex", "claude-code"]),
  skillIds: z.array(z.string().min(1).max(256)).min(1).max(32),
  skillSources: z.array(z.object({ id: z.string().min(1).max(256), sourceId: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(32).optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.harnessId === "codex" ? "codex" : "anthropic-cli") !== value.providerId ||
      new Set(value.skillIds).size !== value.skillIds.length ||
      new Set(value.skillSources?.map(source => source.id)).size !== (value.skillSources?.length ?? 0) ||
      value.skillSources?.some(source => !value.skillIds.includes(source.id))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid exact skill selection." })
  }
})

const WorkspacePromptQueueExactRunRequestSchema = z.object({
  queuePayloadVersion: z.literal(2).optional(),
  nativePermission: WorkspacePromptQueueNativePermissionSchema.nullable().optional(),
  skills: WorkspacePromptQueueSkillsSchema.optional(),
  prompt: z.string().min(1),
  displayPrompt: z.string().min(1),
  submittedAt: z.string().datetime(),
  modelId: z.string().min(1),
  modelChoice: CodevalancheModelChoiceSchema.optional(),
  reasoningEffort: CodevalancheWorkspaceAgentReasoningEffortSchema.nullable().optional(),
  nativeParameter: WorkspacePromptQueueNativeParameterSchema.optional(),
  executionContext: CodevalancheComposerExecutionContextSchema.optional(),
  mode: z.enum(["write", "evaluate", "plan", "chat"]),
  attachmentBatchId: WorkspacePromptQueueAttachmentIdSchema.optional(),
  attachmentIds: z.array(WorkspacePromptQueueAttachmentIdSchema)
    .max(WORKSPACE_PROMPT_QUEUE_PROVIDER_ATTACHMENT_MAX_COUNT),
  // A request that presents a revision must present the durable row's value.
  workspaceRevision: z.string().min(1).max(128).optional(),
}).strict()

export const WorkspacePromptQueueCanonicalRunRequestSchema = z.union([
  WorkspacePromptQueueExactRunRequestSchema,
  WorkspacePromptQueueExactRunRequestSchema.omit({ modelId: true, modelChoice: true }).extend({
    modelId: z.never().optional(), modelChoice: CodevalancheAgentDefaultChoiceSchema,
  }).strict().superRefine((request, context) => {
    if ("modelId" in request) context.addIssue({ code: "custom", message: "invalid_model_choice" })
  }),
]).superRefine((request, context) => {
  if ((request.queuePayloadVersion === 2) !== (request.nativePermission !== undefined)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["nativePermission"], message: "Versioned queue permission must be explicit, including null." })
  }
  if (new Set(request.attachmentIds).size !== request.attachmentIds.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["attachmentIds"],
      message: "Queued provider attachment IDs must be unique and ordered.",
    })
  }
})

export type WorkspacePromptQueueCanonicalRunRequest = z.infer<
  typeof WorkspacePromptQueueCanonicalRunRequestSchema
>

