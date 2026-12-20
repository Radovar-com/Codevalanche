import { z } from "zod"
import { CodevalancheWorkspaceAssistantFileChangeSchema } from "./shared.ts"

// Assistant turn history and quality snapshot schemas.
const CodevalancheWorkspaceAssistantTurnSchema = z.object({
  id: z.string().min(1),
  conversationId: z.string().min(1).optional(),
  prompt: z.string().min(1),
  summary: z.string().min(1),
  changedPaths: z.array(z.string().min(1)),
  fileChanges: z.array(CodevalancheWorkspaceAssistantFileChangeSchema),
  modelId: z.string().min(1),
  fallbackUsed: z.boolean(),
  createdAt: z.string().datetime(),
})



export type CodevalancheWorkspaceAssistantTurn = z.infer<typeof CodevalancheWorkspaceAssistantTurnSchema>

export const CodevalancheWorkspaceAssistantHistorySchema = z.object({
  workspaceId: z.string().min(1),
  turns: z.array(CodevalancheWorkspaceAssistantTurnSchema),
})



export type CodevalancheWorkspaceAssistantHistory = z.infer<typeof CodevalancheWorkspaceAssistantHistorySchema>
