import { z } from "zod"

const SourceDecisionAuthorityOverrideSchema = z.object({
  axis: z.string().min(1),
  sourceId: z.string().min(1),
  candidateId: z.string().min(1).optional(),
}).strict()

export const SourceDecisionDiagnosticsSchema = z.object({
  hasSourceIntake: z.boolean(),
  intakeId: z.string().min(1).optional(),
  intakeMode: z.string().min(1).optional(),
  primarySource: z.string().min(1).optional(),
  sourceIds: z.array(z.string().min(1)).optional(),
  authorityConflictIds: z.array(z.string().min(1)).optional(),
  unresolvedDecisionIds: z.array(z.string().min(1)),
  selectedAuthorityOverrides: z.array(SourceDecisionAuthorityOverrideSchema),
  delegatedSourceQuestions: z.array(z.string().min(1)),
  skippedSourceQuestions: z.array(z.string().min(1)),
  sourceDecisionCount: z.number().int().nonnegative(),
  provenance: z.literal("implementation_brief"),
}).strict()

const SourceDecisionDiagnosticsEntrySchema = z.object({
  runId: z.string().min(1),
  diagnostics: SourceDecisionDiagnosticsSchema,
}).strict()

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

export type SourceDecisionDiagnostics = z.infer<typeof SourceDecisionDiagnosticsSchema>
export type SourceDecisionDiagnosticsEntry = z.infer<
  typeof SourceDecisionDiagnosticsEntrySchema
>
export type SourceDecisionDiagnosticsReportSummary = z.infer<
  typeof SourceDecisionDiagnosticsReportSummarySchema
>
