import { z } from "zod"

const CodevalancheWorkspaceVisualDiffArtifactSchema = z.object({
  kind: z.enum(["before", "after", "diff"]),
  url: z.string().min(1),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  capturedAt: z.string().datetime().optional(),
  source: z.enum(["preview_screenshot", "computed_diff"]).prefault("preview_screenshot"),
})

export const CodevalancheWorkspaceVisualDiffContractSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  workspaceId: z.string().min(1),
  changedPaths: z.array(z.string().min(1)),
  status: z.enum(["available", "partial", "foundation_only", "not_applicable"]),
  artifacts: z.array(CodevalancheWorkspaceVisualDiffArtifactSchema),
  changedRegions: z.array(z.object({
    x: z.number().nonnegative(),
    y: z.number().nonnegative(),
    width: z.number().positive(),
    height: z.number().positive(),
    score: z.number().min(0).max(1).optional(),
  })).prefault([]),
  limitation: z.string().min(1).nullable(),
})

export type CodevalancheWorkspaceVisualDiffContract = z.infer<typeof CodevalancheWorkspaceVisualDiffContractSchema>

export function buildCodevalancheWorkspaceVisualDiffContract(input: {
  runId: string
  workspaceId: string
  changedPaths: string[]
  artifacts?: CodevalancheWorkspaceVisualDiffContract["artifacts"]
  changedRegions?: CodevalancheWorkspaceVisualDiffContract["changedRegions"]
}): CodevalancheWorkspaceVisualDiffContract {
  const visualPaths = input.changedPaths.filter(isVisualWorkspacePath)
  const artifacts = input.artifacts || []
  const hasBeforeAfter = artifacts.some((artifact) => artifact.kind === "before") &&
    artifacts.some((artifact) => artifact.kind === "after")
  const hasAnyScreenshot = artifacts.some((artifact) => artifact.kind === "before" || artifact.kind === "after")

  return {
    version: 1,
    runId: input.runId,
    workspaceId: input.workspaceId,
    changedPaths: visualPaths,
    status: visualPaths.length === 0
      ? "not_applicable"
      : hasBeforeAfter
        ? "available"
        : hasAnyScreenshot
          ? "partial"
          : "foundation_only",
    artifacts,
    changedRegions: input.changedRegions || [],
    limitation: visualPaths.length === 0
      ? "No visual workspace paths changed in this run."
      : hasBeforeAfter
        ? null
        : hasAnyScreenshot
          ? "Only one side of the visual comparison was captured; open preview before the next run to capture before/after evidence."
          : "Screenshot capture requires a running preview session; file-level visual candidates are tracked for the before/after pipeline.",
  }
}

function isVisualWorkspacePath(path: string) {
  return /\.(tsx|jsx|css|scss|mdx)$/i.test(path) ||
    path.startsWith("app/") ||
    path.startsWith("components/")
}
