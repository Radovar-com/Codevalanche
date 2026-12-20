import type {
  SourceDecisionDiagnosticsEntry,
  SourceDecisionDiagnosticsReportSummary,
} from "./schemas/source-decision-diagnostics.ts"

export function summarizeSourceDecisionDiagnosticsEntries(
  entries: SourceDecisionDiagnosticsEntry[],
): SourceDecisionDiagnosticsReportSummary {
  const latestSourceIntakeEntry = entries.find((entry) => entry.diagnostics.hasSourceIntake) || null
  const historicalUnresolvedDecisionCount = entries.reduce(
    (total, entry) => total + entry.diagnostics.unresolvedDecisionIds.length,
    0,
  )
  const currentUnresolvedDecisionCount = latestSourceIntakeEntry?.diagnostics.unresolvedDecisionIds.length || 0

  const summary = {
    runCount: entries.length,
    sourceIntakeRunCount: entries.filter((entry) => entry.diagnostics.hasSourceIntake).length,
    unresolvedDecisionCount: currentUnresolvedDecisionCount,
    currentUnresolvedDecisionCount,
    historicalUnresolvedDecisionCount,
    selectedAuthorityOverrideCount: entries.reduce(
      (total, entry) => total + entry.diagnostics.selectedAuthorityOverrides.length,
      0,
    ),
    delegatedSourceQuestionCount: entries.reduce(
      (total, entry) => total + entry.diagnostics.delegatedSourceQuestions.length,
      0,
    ),
    skippedSourceQuestionCount: entries.reduce(
      (total, entry) => total + entry.diagnostics.skippedSourceQuestions.length,
      0,
    ),
  }

  return latestSourceIntakeEntry
    ? { ...summary, latestSourceIntakeRunId: latestSourceIntakeEntry.runId }
    : summary
}
