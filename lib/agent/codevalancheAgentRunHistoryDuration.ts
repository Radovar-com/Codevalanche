import { hasCodevalancheAgentRunStatusCapability } from "./codevalancheAgentRunStatusTable.ts"
import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"

/** Journal timestamps alone cannot establish that the engine ended the run. */
export function resolveCodevalancheAgentRunHistoryDurationMs(
  events: readonly CodevalancheAgentEvent[],
  state: Pick<CodevalancheAgentRunState, "status" | "startedAt" | "finishedAt">,
): number | null {
  const startedAt = state.startedAt ?? events.find((event) => event.kind === "run.started")?.ts
  if (!startedAt || !state.finishedAt || !hasCodevalancheAgentRunStatusCapability(state.status, "terminal")) return null
  // A recovery choice may close this OLD run minutes after the worker died.
  // Neither its last output (a quiet model may work much longer) nor the
  // delayed reconciliation event proves an exact work end. Omit "Worked";
  // retain the real terminal timestamp for chronology.
  if (events.some((event) => event.kind === "tool.failed"
    && (event.payload as { error?: { code?: unknown } } | null)?.error?.code
      === "external_agent_interrupted_by_runtime_restart")) return null
  const startedAtMs = Date.parse(startedAt)
  const finishedAtMs = Date.parse(state.finishedAt)
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(finishedAtMs) || finishedAtMs < startedAtMs) {
    return null
  }
  return finishedAtMs - startedAtMs
}
