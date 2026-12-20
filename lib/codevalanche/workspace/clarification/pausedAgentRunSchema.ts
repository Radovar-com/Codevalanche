import { z } from "zod"

import { IntentProfileSchema } from "../workspaceIntentTypes.ts"
import { CodevalancheWorkspaceClarificationRequestSchema } from "../schemas/clarification.ts"
import { CodevalancheWorkspaceAgentLoopWriteAuthorizationSchema } from "../studioAgentLoopPermission.ts"
import { CodevalancheWorkspaceAgentReasoningEffortSchema } from "../workspaceAgentLoopRequest.ts"
import {
  WorkspaceDemoIntakeSourceSchema,
  WorkspaceFigmaIntakeSourceSchema,
} from "../workspaceProjectIntake.ts"
import { CodevalancheModelChoiceSchema } from "../codevalancheModelChoiceSchema.ts"

export const PausedRunResumeLifecycleSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("claimed"),
    attemptId: z.string().trim().min(1).max(160),
    claimedAt: z.string().datetime(),
    leaseExpiresAt: z.string().datetime(),
  }).strict(),
  z.object({
    state: z.literal("started"),
    attemptId: z.string().trim().min(1).max(160),
    claimedAt: z.string().datetime(),
    startedAt: z.string().datetime(),
  }).strict(),
  z.object({
    state: z.literal("completed"),
    attemptId: z.string().trim().min(1).max(160),
    claimedAt: z.string().datetime(),
    startedAt: z.string().datetime(),
    completedAt: z.string().datetime(),
  }).strict(),
  z.object({
    state: z.literal("cancelled"),
    cancelledAt: z.string().datetime(),
    reason: z.enum(["user_cancelled", "recovery_abandoned"]),
    previousState: z.enum(["waiting", "claimed", "started"]),
    attemptId: z.string().trim().min(1).max(160).optional(),
    claimedAt: z.string().datetime().optional(),
    startedAt: z.string().datetime().optional(),
    permissionCleanup: z.discriminatedUnion("state", [
      z.object({ state: z.literal("pending") }).strict(),
      z.object({
        state: z.literal("completed"),
        completedAt: z.string().datetime(),
      }).strict(),
    ]).optional(),
  }).strict(),
])

export const PausedRunSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  request: CodevalancheWorkspaceClarificationRequestSchema,
  intentProfile: IntentProfileSchema,
  originalInput: z.object({
    prompt: z.string().min(1),
    displayPrompt: z.string().min(1).optional(),
    conversationId: z.string().min(1).max(96).optional(),
    modelId: z.string().min(1),
    modelChoice: CodevalancheModelChoiceSchema.optional(),
    reasoningEffort: CodevalancheWorkspaceAgentReasoningEffortSchema.optional(),
    mode: z.enum(["write", "evaluate", "plan", "chat"]),
    runChecks: z.boolean().optional(),
    checksExecutionMode: z.enum(["local", "e2b"])
      .transform((): "e2b" => "e2b")
      .optional(),
    runPreview: z.boolean().optional(),
    // Legacy persisted records may contain this former product cap. It is
    // accepted for migration only and ignored when the run resumes.
    maxIterations: z.number().int().min(1).optional(),
    attachmentBatchId: z.string().min(1).optional(),
    attachmentIds: z.array(z.string().min(1)).prefault([]),
    selectedPath: z.string().min(1).optional(),
    demoSource: WorkspaceDemoIntakeSourceSchema.optional(),
    figmaSource: WorkspaceFigmaIntakeSourceSchema.optional(),
    writeAuthorization: CodevalancheWorkspaceAgentLoopWriteAuthorizationSchema.optional(),
  }),
  createdAt: z.string().datetime(),
  resumeLifecycle: PausedRunResumeLifecycleSchema.optional(),
})

export const PausedRunsDocumentSchema = z.object({
  workspaceId: z.string().min(1),
  pausedRuns: z.array(PausedRunSchema),
})

export type PausedRun = z.infer<typeof PausedRunSchema>
export type PausedRunsDocument = z.infer<typeof PausedRunsDocumentSchema>

export type PausedRunControlPlaneReadWarning = {
  code: "invalid_terminal_record" | "entry_workspace_mismatch"
  pausedRunId?: string
}
