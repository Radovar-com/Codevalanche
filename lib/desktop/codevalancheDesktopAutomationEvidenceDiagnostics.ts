
type AutomationEvidenceOperation = "record" | "read" | "cleanup"
export type AutomationEvidenceDiagnostic = {
  workspaceRoot: string
  automationId: string
  operation: AutomationEvidenceOperation
  code: "success_evidence_capacity" | "success_evidence_corrupt" | "success_evidence_io" | "success_evidence_diagnostics_capacity" | "success_evidence_store_unconfirmed"
  runId: string | null
  at: string
}

