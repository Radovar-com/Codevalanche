import type { CodevalancheAgentEventLogVerification } from "./codevalancheAgentDurableEventLog.ts"

export function isCodevalancheAgentEventLogVerificationVerifiedClean(
  verification: Pick<CodevalancheAgentEventLogVerification, "mode" | "verified" | "state">,
): boolean {
  return verification.mode === "local_hmac_sha256" && verification.verified && verification.state === "clean"
}

export function assertCodevalancheAgentEventLogVerificationAllowsMutation(
  verification: {
    mode: CodevalancheAgentEventLogVerification["mode"]
    verified: boolean
    state: CodevalancheAgentEventLogVerification["state"]
    reason?: string | null
    firstInvalidLine?: number
  },
): void {
  if (!isCodevalancheAgentEventLogVerificationVerifiedClean(verification)) {
    throw new Error(buildCodevalancheAgentEventLogNotCleanError(verification))
  }
}

export function buildCodevalancheAgentEventLogNotCleanError(
  verification: {
    state: CodevalancheAgentEventLogVerification["state"]
    reason?: string | null
    firstInvalidLine?: number
  },
): string {
  return [
    "codevalanche_agent_event_log_not_clean",
    verification.state,
    verification.firstInvalidLine ?? "unknown",
    verification.reason || "unknown",
  ].join(":")
}
