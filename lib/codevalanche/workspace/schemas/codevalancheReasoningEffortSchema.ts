import { z } from "zod"

// Canonical reasoning-effort vocabulary. Lives in a leaf schema module so the
// run schema (schemas/agent-loop.ts) and the request contract
// (workspaceAgentLoopRequest.ts) can both consume it without creating a
// runtime cycle through the workspace store graph.
export const CodevalancheWorkspaceAgentReasoningEffortSchema = z.string().min(1).max(64)

export type CodevalancheWorkspaceAgentReasoningEffort = z.infer<
  typeof CodevalancheWorkspaceAgentReasoningEffortSchema
>
