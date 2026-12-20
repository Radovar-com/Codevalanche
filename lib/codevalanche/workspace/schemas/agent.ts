import { z } from "zod"
import {
  CodevalancheWorkspaceAgentToolNameSchema,
  CodevalancheWorkspaceSessionActorMetadataSchema,
} from "./shared.ts"

// Agent tool invocation and tool-history schemas.

const CodevalancheWorkspaceAgentToolDefinitionSchema = z.object({
  name: CodevalancheWorkspaceAgentToolNameSchema,
  label: z.string().min(1),
  description: z.string().min(1),
  inputSchema: z.record(z.string(), z.string().min(1)),
  writeAccess: z.boolean(),
  riskLevel: z.enum(["read_only", "workspace_write", "command_execution"]),
  requiresConformance: z.boolean(),
  requiresPreview: z.boolean(),
  requiresHumanReview: z.boolean(),
})



export type CodevalancheWorkspaceAgentToolDefinition = z.infer<
  typeof CodevalancheWorkspaceAgentToolDefinitionSchema
>



const CodevalancheWorkspaceAgentToolInvocationSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  toolName: CodevalancheWorkspaceAgentToolNameSchema,
  status: z.enum(["success", "error"]),
  summary: z.string().min(1),
  writeAccess: z.boolean(),
  changedPaths: z.array(z.string().min(1)),
  input: z.record(z.string(), z.unknown().optional()).optional(),
  data: z.unknown().optional(),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime(),
  durationMs: z.number().int().nonnegative(),
}).merge(CodevalancheWorkspaceSessionActorMetadataSchema)



export type CodevalancheWorkspaceAgentToolInvocation = z.infer<
  typeof CodevalancheWorkspaceAgentToolInvocationSchema
>



export const CodevalancheWorkspaceAgentToolHistoryEntrySchema = CodevalancheWorkspaceAgentToolInvocationSchema.omit({
  data: true,
})



export type CodevalancheWorkspaceAgentToolHistoryEntry = z.infer<
  typeof CodevalancheWorkspaceAgentToolHistoryEntrySchema
>



export const CodevalancheWorkspaceAgentToolHistorySchema = z.preprocess(
  normalizeAvailableAgentToolHistory,
  z.object({
    workspaceId: z.string().min(1),
    entries: z.array(CodevalancheWorkspaceAgentToolHistoryEntrySchema),
  }),
)



export type CodevalancheWorkspaceAgentToolHistory = z.infer<
  typeof CodevalancheWorkspaceAgentToolHistorySchema
>

function normalizeAvailableAgentToolHistory(raw: unknown): unknown {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) return raw

  return {
    ...raw,
    entries: raw.entries.filter((entry) =>
      isRecord(entry) && CodevalancheWorkspaceAgentToolNameSchema.safeParse(entry.toolName).success
    ),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
