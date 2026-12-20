import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"

/** One recorded choice, shared by history and old journals. A choice is never a live run verdict. */
export function readCodevalancheChatRecovery(event: CodevalancheAgentEvent) {
  if (event.kind !== "run.recovery.decision") return null
  const payload = event.payload as { decision?: unknown; uncertainToolCallId?: unknown; handoffRunId?: unknown } | null
  return {
    decision: typeof payload?.decision === "string" ? payload.decision : "unknown",
    uncertainToolCallId: payload?.uncertainToolCallId,
    handedOff: Boolean(payload?.handoffRunId),
  }
}
