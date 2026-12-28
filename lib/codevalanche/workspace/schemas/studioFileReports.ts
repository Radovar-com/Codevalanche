import { z } from "zod"
import { workspaceRouteTargets, workspaceContractTargets } from "../../../generated/contracts/workspace-routes/workspace-tree-limits.ts"
import { CodevalancheWorkspaceCompareResultSchema, type CodevalancheWorkspaceCompareResult } from "./history.ts"
import { CodevalancheWorkspaceTemplateIdSchema } from "./shared.ts"

const count = z.number().int().nonnegative()
const reportPaths = z.array(z.string().min(1))
const intake = z.object({
  workspaceId: z.string().min(1),
  workspaceName: z.string(),
  templateId: CodevalancheWorkspaceTemplateIdSchema,
  sourceOfTruth: z.literal("tier2_code"),
  intakeRole: z.literal("creation_brief"),
  brief: z.object({
    value: z.string(), suppliedByUser: z.boolean(), storedInManifest: z.boolean(), documentPath: z.string(),
  }),
  generationPlan: z.object({
    objective: z.string(), templateDirection: z.string(),
    primaryRouteTargets: reportPaths, expectedContractTargets: reportPaths,
    acceptanceCriteria: z.array(z.string()), recommendedNextPrompts: z.array(z.string()),
  }),
  currentProjectShape: z.object({
    fileCount: count, routeCount: count, componentCount: count, contractCount: count,
    routeFiles: reportPaths, contractFiles: reportPaths,
  }),
  guardrails: z.array(z.string()),
  generatedAt: z.string().datetime(),
}).refine(({ currentProjectShape: shape, generationPlan: plan }) =>
  shape.fileCount >= shape.routeCount + shape.contractCount + shape.componentCount &&
  shape.routeCount === shape.routeFiles.length && shape.contractCount === shape.contractFiles.length &&
  plan.primaryRouteTargets.length === Math.min(workspaceRouteTargets, shape.routeCount) &&
  plan.primaryRouteTargets.every((path, i) => path === shape.routeFiles[i]) &&
  plan.expectedContractTargets.length === Math.min(workspaceContractTargets, shape.contractCount) &&
  plan.expectedContractTargets.every((path, i) => path === shape.contractFiles[i]))

function consistentReview(value: CodevalancheWorkspaceCompareResult) {
  const { base, target, files, summary, skippedFiles, skippedFileCount } = value
  if (base.type !== "snapshot" || !base.snapshotId || target.type !== "current" || target.snapshotId !== null) return false
  if (skippedFileCount !== undefined && skippedFileCount < (skippedFiles?.length ?? 0)) return false
  const actual = { added: 0, modified: 0, removed: 0, unchanged: 0 }
  const seen = new Set<string>()
  for (const file of files) {
    if (seen.has(file.path) || file.lineDelta !== file.afterLineCount - file.beforeLineCount) return false
    seen.add(file.path)
    actual[file.status]++
  }
  return actual.added === summary.addedFileCount && actual.removed === summary.removedFileCount &&
    actual.modified === summary.modifiedFileCount && actual.unchanged <= summary.unchangedFileCount &&
    actual.added + actual.removed + actual.modified === summary.changedFileCount
}

const reports = z.object({
  intakeReport: intake.nullish(),
  latestReviewCompare: CodevalancheWorkspaceCompareResultSchema.refine(consistentReview).nullish(),
})

function checked(value: unknown): value is z.infer<typeof reports> {
  return reports.safeParse(value).success
}

export function readStudioFileReports(value: unknown) {
  if (!checked(value)) return null
  const intakeReport = value.intakeReport ?? null
  const latestReviewCompare = value.latestReviewCompare ?? null
  if (intakeReport && latestReviewCompare && intakeReport.workspaceId !== latestReviewCompare.workspaceId) return null
  return { intakeReport, latestReviewCompare }
}

/**
 * The reports beside the project files, each on its own: one that cannot be
 * read is left out and the files stay. Two readable reports of different
 * projects are still refused.
 */
export function readReadableStudioFileReports({ intakeReport, latestReviewCompare }: { intakeReport?: unknown; latestReviewCompare?: unknown }) {
  const intake = readStudioFileReports({ intakeReport })
  const review = readStudioFileReports({ latestReviewCompare })
  const both = readStudioFileReports({ intakeReport: intake?.intakeReport, latestReviewCompare: review?.latestReviewCompare })
  return both && { ...both, reviewUnread: !review }
}
