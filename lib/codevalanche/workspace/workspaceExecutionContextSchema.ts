import { z } from "zod"
import type { CodevalancheComposerExecutionContext } from "./workspaceExecutionContext.ts"
export type { CodevalancheComposerExecutionContext }

export const CodevalancheComposerExecutionContextSchema = z.object({
  additionalFolderPaths: z.array(z.string().min(1).max(4096)).max(32),
  environment: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("existing-worktree"), path: z.string().min(1).max(4096) }).strict(),
    z.object({ kind: z.literal("new-worktree"), branch: z.string().min(1).max(256), startPoint: z.string().min(1).max(256) }).strict(),
  ]).nullable(),
}).strict()

export function normalizeCodevalancheComposerExecutionContext(value: unknown): CodevalancheComposerExecutionContext | undefined {
  if (value === undefined || value === null) return undefined
  const parsed = CodevalancheComposerExecutionContextSchema.safeParse(value)
  if (!parsed.success) throw new Error("workspace_execution_context_invalid")
  return parsed.data
}
