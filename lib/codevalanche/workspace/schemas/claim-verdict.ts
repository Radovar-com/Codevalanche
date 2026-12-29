type ClaimVerdict = "verified" | "unverified" | "unknown" | "failed"

export type CodevalancheWorkspaceClaimVerdictSummary = {
  verdict: ClaimVerdict | "partial"
  claims: {
    id: string
    verdict: ClaimVerdict
    label: string
    evidenceRefs: string[]
    note: string | null
  }[]
  summary: string
}
