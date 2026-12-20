import {
  type IntakeClarificationCandidate,
  type ProjectIntake,
} from "./ProjectIntake.ts"

export function mapProjectIntakeToClarificationCandidates(
  intake: Pick<
    ProjectIntake,
    "sources" | "sourceConfidence" | "authorityConflicts" | "unresolvedDecisions"
  >,
  lowConfidenceThreshold = 0.6,
): IntakeClarificationCandidate[] {
  const candidates: IntakeClarificationCandidate[] = []

  // 1. authorityConflicts -> clarification candidates
  for (const conflict of intake.authorityConflicts) {
    if (conflict.requiresClarification) {
      const mappedSources = conflict.sourceIds.map((sid) => {
        const s = intake.sources.find((src) => src.id === sid)
        return {
          sourceId: sid,
          kind: s?.kind || "prompt",
          label: s?.label,
        }
      })
      candidates.push({
        id: `conflict-${conflict.id}`,
        question: conflict.description,
        rationale: `Conflict detected on authority axis: ${conflict.axis}`,
        severity: conflict.severity === "blocking" ? "blocking" : "non-blocking",
        axis: conflict.axis,
        sourceIds: conflict.sourceIds,
        sources: mappedSources,
      })
    }
  }

  // 2. unresolvedDecisions -> clarification candidates
  for (const decision of intake.unresolvedDecisions) {
    const mappedSources = decision.sourceIds.map((sid) => {
      const s = intake.sources.find((src) => src.id === sid)
      return {
        sourceId: sid,
        kind: s?.kind || "prompt",
        label: s?.label,
      }
    })
    candidates.push({
      id: `decision-${decision.id}`,
      question: decision.question,
      rationale: `Unresolved decision regarding source authority axis: ${decision.axis || "general"}`,
      severity: decision.materialToImplementation ? "blocking" : "non-blocking",
      axis: decision.axis,
      sourceIds: decision.sourceIds,
      sources: mappedSources,
    })
  }

  // 3. low-confidence source references -> clarification candidates
  for (const [sourceId, confidenceRecord] of Object.entries(intake.sourceConfidence)) {
    if (confidenceRecord.confidence < lowConfidenceThreshold) {
      const s = intake.sources.find((src) => src.id === sourceId)
      candidates.push({
        id: `low-confidence-${sourceId}`,
        question: `Low confidence source: ${s?.label || sourceId}. ${confidenceRecord.reason}`,
        rationale: `Source confidence (${confidenceRecord.confidence}) is below the threshold of ${lowConfidenceThreshold}.`,
        severity: "non-blocking",
        axis: undefined,
        sourceIds: [sourceId],
        sources: [
          {
            sourceId,
            kind: s?.kind || "prompt",
            label: s?.label,
          },
        ],
      })
    }
  }

  return candidates
}
