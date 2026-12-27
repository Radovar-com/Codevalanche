import { z } from "zod"
import { keepExtras } from "../../../core/keepExtras.ts"
import { logRead, previewRead, previewEdit } from "../../../generated/contracts/workspace-routes/preview-replies.ts"

// Workspace preview, diagnostic, and runtime-fix schemas.
export const CodevalancheWorkspacePreviewStatusSchema = z.enum([
  "idle",
  "installing",
  "starting",
  "running",
  "stopped",
  "failed",
])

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

// A live preview can report an empty log location. This reader neither opens
// the log nor changes the persisted session schema. Keep future diagnostics.
const previewSessionReply = keepExtras(CodevalancheWorkspacePreviewSessionSchema.extend({ logPath: z.string() }))
// GET and POST share the session reader. The older bridge omitted the echo.
const previewEnvelope = keepExtras(previewRead.session).partial({ workspaceId: true }).extend({
  error: z.string().optional().catch(undefined),
  session: previewRead.session.shape.session.and(previewEdit.session.shape.session).and(previewSessionReply),
})
const previewFailure = z.looseObject({ error: z.string().optional().catch(undefined) })

export function readWorkspacePreviewReply(raw: unknown, workspaceId: string) {
  const { data } = previewEnvelope.safeParse(raw)
  if (data && data.session.workspaceId === workspaceId &&
      (data.workspaceId === undefined || data.workspaceId === workspaceId)) {
    return data
  }
  const failure = previewFailure.safeParse(raw).data
  return { ...failure, ok: false as const, session: undefined, error: failure?.error }
}

const previewLogLaunch = keepExtras(CodevalancheWorkspacePreviewSessionSchema.pick({
  workspaceId: true, status: true, url: true, startedAt: true, error: true,
}).extend({ launchId: CodevalancheWorkspacePreviewSessionSchema.shape.launchId.nullable() }))
const previewLogs = keepExtras(logRead.logs).partial({ unavailableReason: true }).extend({
  launch: keepExtras(logRead.logs.shape.launch).partial({ launchId: true }).and(previewLogLaunch),
  error: z.never().optional(),
})

export function readWorkspacePreviewLogs(value: unknown, workspaceId: string) {
  const reply = previewLogs.safeParse(value).data
  if (!reply || reply.launch.workspaceId !== workspaceId) return null
  return { ...reply, launch: { ...reply.launch, launchId: reply.launch.launchId ?? undefined } }
}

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
