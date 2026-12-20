import { z } from "zod"

// Workspace preview, diagnostic, and runtime-fix schemas.
export const CodevalancheWorkspacePreviewStatusSchema = z.enum([
  "idle",
  "installing",
  "starting",
  "running",
  "stopped",
  "failed",
])



export type CodevalancheWorkspacePreviewStatus = z.infer<typeof CodevalancheWorkspacePreviewStatusSchema>



export const CodevalancheWorkspacePreviewSessionSchema = z.object({
  workspaceId: z.string().min(1),
  status: CodevalancheWorkspacePreviewStatusSchema,
  url: z.string().url().nullable(),
  port: z.number().int().positive().nullable(),
  pid: z.number().int().positive().nullable(),
  logPath: z.string().min(1),
  startedAt: z.string().datetime().nullable(),
  updatedAt: z.string().datetime(),
  error: z.string().nullable(),
  runtimeKind: z.enum(["angular", "next", "static", "vite"]).nullable().optional(),
  sourceEntrypoint: z.literal("index.html").nullable().optional(),
  // Present only while previewEvidenceTruth is enabled; identifies the preview
  // launch that produced this session so browser evidence can be launch-bound.
  launchId: z.string().min(1).optional(),
})



export type CodevalancheWorkspacePreviewSession = z.infer<typeof CodevalancheWorkspacePreviewSessionSchema>

const CodevalancheWorkspaceRuntimeIssueCategorySchema = z.enum([
  "module_resolution",
  "syntax",
  "type",
  "runtime_exception",
  "dependency",
  "port",
  "process",
  "unknown",
])

const CodevalancheWorkspaceRuntimeFixIssueSchema = z.object({
  id: z.string().min(1),
  source: z.enum(["preview", "checks"]),
  severity: z.enum(["error", "warning"]),
  category: CodevalancheWorkspaceRuntimeIssueCategorySchema,
  message: z.string().min(1),
  candidatePaths: z.array(z.string().min(1)),
  suggestedAction: z.string().min(1),
  confidence: z.number().min(0).max(1),
})

export const CodevalancheWorkspaceRuntimeFixPlanStatusSchema = z.enum([
  "not_run",
  "clean",
  "needs_fix",
  "insufficient_signal",
])

export const CodevalancheWorkspaceRuntimeFixPlanSchema = z.object({
  status: CodevalancheWorkspaceRuntimeFixPlanStatusSchema,
  issueCount: z.number().int().nonnegative(),
  candidatePaths: z.array(z.string().min(1)),
  issues: z.array(CodevalancheWorkspaceRuntimeFixIssueSchema),
  summary: z.string().min(1),
})

