import type { CodevalancheWorkspaceImplementationBrief } from "../schemas/clarification.ts"
import {
  SourceDecisionDiagnosticsSchema,
  type SourceDecisionDiagnostics,
} from "../schemas/source-decision-diagnostics.ts"

const SOURCE_DECISION_PREFIX = "source."
const SOURCE_AUTHORITY_PREFIX = "sourceAuthority."

export function summarizeSourceDecisions(
  brief: CodevalancheWorkspaceImplementationBrief,
): SourceDecisionDiagnostics {
  const delegatedSourceQuestions: string[] = []
  const skippedSourceQuestions: string[] = []
  let sourceDecisionCount = 0

  for (const [key, value] of Object.entries(brief.userDecisions)) {
    if (key.startsWith(SOURCE_DECISION_PREFIX)) {
      const candidateId = key.slice(SOURCE_DECISION_PREFIX.length)
      if (value !== "unanswered") {
        sourceDecisionCount++
      }
      if (value === "decide_for_me") {
        delegatedSourceQuestions.push(candidateId)
      } else if (value === "skipped") {
        skippedSourceQuestions.push(candidateId)
      }
    }
  }

  const selectedAuthorityOverrides: {
    axis: string
    sourceId: string
    candidateId?: string
  }[] = []

  for (const [key, value] of Object.entries(brief.userDecisions)) {
    if (key.startsWith(SOURCE_AUTHORITY_PREFIX)) {
      const axis = key.slice(SOURCE_AUTHORITY_PREFIX.length)
      const candidate = findAuthorityCandidate(brief, axis, value)
      selectedAuthorityOverrides.push({
        axis,
        sourceId: value,
        candidateId: candidate?.id,
      })
    }
  }

  const unresolvedDecisionIds: string[] = []
  if (brief.sourceIntake) {
    const hiddenConflictKeys = buildHiddenConflictKeys(brief)
    for (const candidate of brief.sourceIntake.clarificationCandidates) {
      if (candidate.id.startsWith("conflict-") && hiddenConflictKeys.has(buildCandidateKey(candidate))) {
        continue
      }
      const answer = brief.userDecisions[`${SOURCE_DECISION_PREFIX}${candidate.id}`]
      if (
        (!answer || answer === "skipped" || answer === "unanswered") &&
        candidate.severity === "blocking"
      ) {
        unresolvedDecisionIds.push(candidate.id)
      }
    }
  }

  const uniqueUnresolved = Array.from(new Set(unresolvedDecisionIds))

  return SourceDecisionDiagnosticsSchema.parse({
    hasSourceIntake: !!brief.sourceIntake,
    ...(brief.sourceIntake?.intakeId ? { intakeId: brief.sourceIntake.intakeId } : {}),
    ...(brief.sourceIntake?.intakeMode ? { intakeMode: brief.sourceIntake.intakeMode } : {}),
    ...(brief.sourceIntake?.primarySource ? { primarySource: brief.sourceIntake.primarySource } : {}),
    ...(brief.sourceIntake?.sourceIds ? { sourceIds: [...brief.sourceIntake.sourceIds] } : {}),
    ...(brief.sourceIntake?.authorityConflictIds
      ? { authorityConflictIds: [...brief.sourceIntake.authorityConflictIds] }
      : {}),
    unresolvedDecisionIds: uniqueUnresolved,
    selectedAuthorityOverrides,
    delegatedSourceQuestions,
    skippedSourceQuestions,
    sourceDecisionCount,
    provenance: "implementation_brief",
  })
}

export function buildSourceDecisionDiagnosticsEntries(
  runs: Array<{
    id: string
    implementationBrief?: CodevalancheWorkspaceImplementationBrief | null
  }>,
) {
  return runs.flatMap((run) =>
    run.implementationBrief
      ? [{ runId: run.id, diagnostics: summarizeSourceDecisions(run.implementationBrief) }]
      : []
  )
}

function findAuthorityCandidate(
  brief: CodevalancheWorkspaceImplementationBrief,
  axis: string,
  sourceId: string,
) {
  const matchingAxisCandidates = brief.sourceIntake?.clarificationCandidates
    .filter((candidate) => candidate.axis === axis) || []

  return matchingAxisCandidates.find(
    (candidate) => brief.userDecisions[`${SOURCE_DECISION_PREFIX}${candidate.id}`] === sourceId,
  ) || matchingAxisCandidates.find(
    (candidate) => candidate.sourceIds.includes(sourceId),
  )
}

function buildHiddenConflictKeys(brief: CodevalancheWorkspaceImplementationBrief) {
  const keys = new Set<string>()
  for (const candidate of brief.sourceIntake?.clarificationCandidates || []) {
    if (candidate.id.startsWith("decision-")) {
      keys.add(buildCandidateKey(candidate))
    }
  }
  return keys
}

function buildCandidateKey(
  candidate: NonNullable<CodevalancheWorkspaceImplementationBrief["sourceIntake"]>["clarificationCandidates"][number],
) {
  return `${candidate.axis || "general"}:${[...candidate.sourceIds].sort().join("|")}`
}
