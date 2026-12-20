import type { CodevalancheRunStopOutcome } from "./runStopVerification.ts"

export type CodevalancheRunInventoryScope = "worker_and_descendants" | "worker_lease_only" | "none"

export function normalizeCodevalancheRunStopOutcomeForInventory(
  outcome: CodevalancheRunStopOutcome,
  scope: CodevalancheRunInventoryScope | null,
): CodevalancheRunStopOutcome {
  if (outcome.state !== "stopped") return outcome
  if (scope === "worker_and_descendants") return outcome
  return {
    state: "stop_unverified",
    reason: `inventory_scope_${scope ?? "unavailable"}`,
    undetermined: [],
  }
}
