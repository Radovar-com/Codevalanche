import type { CodevalancheAgentEventLogVerification } from "./codevalancheAgentDurableEventLog.ts"

/**
 * Every runtime truth mode the platform can report, as a runtime value.
 * `CodevalancheRuntimeTruthMode` is DERIVED from this list, so a new mode cannot
 * be added to the type without landing here, where the approval-policy
 * resolver matrix in tests/codevalanche-desktop-codex-cli-provider.test.mts
 * iterates it and immediately exercises the new mode against the resolver.
 */
const CODEVALANCHE_RUNTIME_TRUTH_MODES = [
  "durable",
  "volatile-readonly",
  "invalid-for-mutation",
  /**
   * The log could not be OPENED right now because another process was holding
   * its lock, and nothing was learned about its contents.
   *
   * This is deliberately NOT `invalid-for-mutation`. That mode is a verdict on
   * the bytes -- it says the chain does not verify and tells the operator to
   * go fix their log. A lock timeout says the opposite: the log is very
   * probably fine and somebody else is reading it. Collapsing the two turned a
   * peer's two-second hold into a session that could never start a run and
   * blamed the user's event log for it.
   */
  "event-log-busy",
] as const

export type CodevalancheRuntimeTruthMode = (typeof CODEVALANCHE_RUNTIME_TRUTH_MODES)[number]

export type CodevalancheRuntimeTruth = {
  truthMode: CodevalancheRuntimeTruthMode
  eventLogRootConfigured: boolean
  verification?: CodevalancheAgentEventLogVerification
}

export function buildCodevalancheRuntimeTruthMutationError(input: {
  truthMode: CodevalancheRuntimeTruthMode | "missing"
  verification?: CodevalancheAgentEventLogVerification
}): string {
  const state = input.verification?.state
  const line = input.verification?.firstInvalidLine
  if (input.truthMode === "event-log-busy") {
    // Busy learned nothing about the log, so it must not carry a verdict on it
    // and must not send the operator off to repair a file that is fine.
    return [
      "codevalanche_runtime_truth_not_durable",
      input.truthMode,
      "event-log=locked-by-another-process",
      "another process is holding the durable event log; retry this action shortly",
    ].join(":")
  }
  return [
    "codevalanche_runtime_truth_not_durable",
    input.truthMode,
    state ? `event-log=${state}` : "event-log=unconfigured",
    line ? `line=${line}` : null,
    "set CODEVALANCHE_AGENT_EVENT_LOG_ROOT to a clean durable event-log directory before running mutating desktop actions",
  ].filter(Boolean).join(":")
}
