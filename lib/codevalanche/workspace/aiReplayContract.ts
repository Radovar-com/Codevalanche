import { z } from "zod"

export const CodevalancheWorkspaceAiReplayContractSchema = z.object({
  version: z.literal(1),
  replayId: z.string().min(1),
  runId: z.string().min(1),
  workspaceId: z.string().min(1),
  conversationId: z.string().min(1),
  prompt: z.string().min(1),
  model: z.object({
    modelId: z.string().min(1),
    reasoningEffort: z.string().min(1).nullable().prefault(null),
  }),
  contextBundle: z.object({
    sourceAuthority: z.literal("tier2_workspace_filesystem"),
    attachmentIds: z.array(z.string().min(1)),
    attachmentNames: z.array(z.string().min(1)),
    truncations: z.array(z.object({
      section: z.string().min(1),
      removedCount: z.number().int().nonnegative(),
      totalTokens: z.number().int().nonnegative(),
      budgetTokens: z.number().int().nonnegative(),
    })),
    omittedInventory: z.array(z.object({
      path: z.string().min(1),
      score: z.number(),
      reason: z.enum(["file_skipped", "low_relevance", "budget_exhausted"]),
      estimatedTokens: z.number().int().nonnegative(),
    })),
  }),
  operations: z.array(z.object({
    invocationId: z.string().min(1),
    toolName: z.string().min(1),
    status: z.enum(["success", "error"]),
    changedPaths: z.array(z.string().min(1)),
    durationMs: z.number().int().nonnegative(),
  })),
  changedFiles: z.array(z.string().min(1)),
  usage: z.object({
    startedAt: z.string().datetime(),
    completedAt: z.string().datetime(),
    durationMs: z.number().int().nonnegative(),
  }),
  degradedState: z.object({
    fallbackUsed: z.boolean(),
    status: z.enum(["completed", "completed_with_warnings", "failed"]),
    limitations: z.array(z.string().min(1)),
  }),
  deterministicReplay: z.object({
    supported: z.literal(false),
    reason: z.string().min(1),
  }),
})

