import { z } from "zod"

// Readiness, checks, stabilization, metrics, and release-gate schemas.
export const CodevalancheWorkspaceReadinessStatusSchema = z.enum(["pass", "warn", "blocked"])

const CodevalancheWorkspaceCheckStatusSchema = z.enum(["pass", "fail", "skipped"])

export const CodevalancheWorkspaceCheckResultSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  status: CodevalancheWorkspaceCheckStatusSchema,
  command: z.string().min(1).nullable(),
  summary: z.string().min(1),
  outputTail: z.string(),
  durationMs: z.number().int().nonnegative(),
})

