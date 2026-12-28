type CodevalancheAgentEventLogVerification = {
  mode: "local_hmac_sha256" | "legacy_unsigned"
  verified: boolean
  state: "clean" | "legacy-unsigned" | "unsigned-tail" | "chain-mismatch" | "missing-audit" | "missing-events" | "missing-head" | "missing-anchor" | "head-mismatch" | "anchor-mismatch" | "rollback-detected"
  verifiedCount: number
  totalCount: number
  firstInvalidLine?: number
  reason?: string | null
}

/** Every runtime truth mode an answer can carry. */
export type CodevalancheRuntimeTruthMode =
  | "durable"
  | "volatile-readonly"
  | "invalid-for-mutation"
  /**
   * The log could not be opened now because another process held its lock.
   * Nothing was learned about its contents, so this is not `invalid-for-mutation`.
   */
  | "event-log-busy"

export type CodevalancheRuntimeTruth = {
  truthMode: CodevalancheRuntimeTruthMode
  eventLogRootConfigured: boolean
  verification?: CodevalancheAgentEventLogVerification
}
