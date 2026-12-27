import { z } from "zod"

export const SourceDecisionDiagnosticsReportSummarySchema = z.object({
  runCount: z.number().int().nonnegative(),
  sourceIntakeRunCount: z.number().int().nonnegative(),
  unresolvedDecisionCount: z.number().int().nonnegative(),
  currentUnresolvedDecisionCount: z.number().int().nonnegative(),
  historicalUnresolvedDecisionCount: z.number().int().nonnegative(),
  latestSourceIntakeRunId: z.string().min(1).optional(),
  selectedAuthorityOverrideCount: z.number().int().nonnegative(),
  delegatedSourceQuestionCount: z.number().int().nonnegative(),
  skippedSourceQuestionCount: z.number().int().nonnegative(),
}).strict()
