export type CodevalancheVerificationDerivation = {
  method: string
  inputs: Array<{
    kind: string
    ref: string
    seq?: number | null
    sha256?: string | null
  }>
  outcome: "verified" | "rejected" | "unavailable"
  details?: Record<string, string | number | boolean | null>
}
