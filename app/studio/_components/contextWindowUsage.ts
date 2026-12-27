import type { CodevalancheAgentStudioContextOccupancy, CodevalancheAgentStudioProjection } from "../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { readCodevalancheAgentStudioDisplayStatus } from "../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { isCodevalancheAgentDefaultRunChoice, type CodevalancheRunModelChoice } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { readCodevalancheStudioFormattingLocale } from "../../../lib/localization/codevalancheStudioLocalization.ts"

type ContextOccupancyProjection = Pick<CodevalancheAgentStudioProjection, "contextOccupancyInvalidated" | "status" | "nativeRunStatus" | "codex" | "contextOccupancy">

export function isCodevalancheContextOccupancyInvalidated(projection: ContextOccupancyProjection | null | undefined): boolean {
  return projection?.contextOccupancyInvalidated === true || (readCodevalancheAgentStudioDisplayStatus(projection) === "finished"
    && (projection?.codex?.itemCounts.contextCompaction ?? 0) > 0 && !projection?.contextOccupancy)
}

export function resolveCodevalancheRetainedContextOccupancy(input: {
  projection: ContextOccupancyProjection | null | undefined
  snapshotOccupancy?: CodevalancheAgentStudioContextOccupancy | null
}): CodevalancheAgentStudioContextOccupancy | null {
  if (isCodevalancheContextOccupancyInvalidated(input.projection)) return null
  return input.snapshotOccupancy ?? input.projection?.contextOccupancy ?? null
}

/**
 * F5: Claude Code names its window only when a turn ends, so a reading taken
 * during the turn has none. The window the same harness reported for the same
 * model and account stays, instead of the meter emptying for every turn. A
 * reading with its own window, or for another model or account, is kept as is.
 */
export function keepReportedContextWindow(
  next: CodevalancheAgentStudioContextOccupancy | null,
  previous: CodevalancheAgentStudioContextOccupancy | null,
): CodevalancheAgentStudioContextOccupancy | null {
  if (!next || next.modelChoice || next.effectiveWindowTokens !== null || !previous || previous.effectiveWindowTokens === null
    || previous.selectedModelId !== next.selectedModelId || previous.connectionId !== next.connectionId || previous.modelChoice) return next
  return { ...next, effectiveWindowTokens: previous.effectiveWindowTokens }
}

/** The only occupancy percentage Codevalanche renders: exact values reported by the selected harness. */
export function deriveProviderReportedOccupancyPercent(
  contextOccupancy: CodevalancheAgentStudioContextOccupancy | null | undefined,
): number | null {
  const occupancy = contextOccupancy ?? null
  if (
    !occupancy
    || occupancy.kind !== "retained_context"
    || occupancy.precision !== "exact"
    || occupancy.source !== "provider_reported"
    || !Number.isFinite(occupancy.activeContextTokens)
    || occupancy.activeContextTokens < 0
    || occupancy.effectiveWindowTokens === null
    || !Number.isFinite(occupancy.effectiveWindowTokens)
    || occupancy.effectiveWindowTokens <= 0
  ) return null
  const used = occupancy.activeContextTokens
  const window = occupancy.effectiveWindowTokens
  if (used >= window) return 100
  // Scale before division: 11 of 2000 must round from 0.55% to 0.6%.
  // For very large counts even the distance to a half step can be lost.
  if (window > Number.MAX_SAFE_INTEGER / 2000 && Number.isSafeInteger(used) && Number.isSafeInteger(window)) {
    const divisor = BigInt(window)
    return Number((BigInt(used) * BigInt(1000) + divisor / BigInt(2)) / divisor) / 10
  }
  return Math.round(used * 1000 / window) / 10
}

/**
 * #141 (12 Oct 2026): how far the context is toward the harness's own automatic
 * compaction, when that threshold is known (reported, or learned and labelled
 * so). At 367k of a 1M window Claude Code compacts; the ring read 37% and
 * implied 63% left. With a threshold the ring fills toward it, as Claude Code's
 * own "Context left until auto-compact" does. Null without one.
 */
export function deriveAutoCompactProgressPercent(
  contextOccupancy: CodevalancheAgentStudioContextOccupancy | null | undefined,
): number | null {
  const occupancy = contextOccupancy ?? null
  const threshold = occupancy?.autoCompactThresholdTokens
  if (
    !occupancy
    || occupancy.kind !== "retained_context"
    || occupancy.precision !== "exact"
    || occupancy.source !== "provider_reported"
    || !Number.isFinite(occupancy.activeContextTokens)
    || occupancy.activeContextTokens < 0
    || typeof threshold !== "number" || !Number.isSafeInteger(threshold) || threshold <= 0
  ) return null
  const percent = (occupancy.activeContextTokens / threshold) * 100
  return Math.max(0, Math.min(100, Math.round(percent * 10) / 10))
}

/** Where the threshold sits on the window's bar, in percent; null when either is unknown or it is past the window. */
export function deriveAutoCompactThresholdPosition(
  contextOccupancy: CodevalancheAgentStudioContextOccupancy | null | undefined,
): number | null {
  const threshold = contextOccupancy?.autoCompactThresholdTokens
  const window = contextOccupancy?.effectiveWindowTokens
  if (typeof threshold !== "number" || threshold <= 0 || typeof window !== "number" || window <= 0 || threshold >= window) return null
  return Math.round((threshold / window) * 1000) / 10
}

/**
 * Hide telemetry as soon as model or account/harness binding changes.
 *
 * L7 (plan nota 10): `bindTo: "conversation"` is for the windows of a Coordinator project (the Coordinator's chat and
 * its agents'). Their turns run on the model the project and the Coordinator chose, not on the composer's selection,
 * which may sit on the owner's last-chosen model; the reading their own run reported is still that conversation's
 * context, so only its kind is checked there.
 */
export function selectBoundContextOccupancy(input: {
  contextOccupancy?: CodevalancheAgentStudioContextOccupancy | null
  selectedModelId: string
  selectedModelChoice?: { readonly connectionId: string } & Partial<CodevalancheRunModelChoice> | null
  bindTo?: "selection" | "conversation"
}): CodevalancheAgentStudioContextOccupancy | null {
  const contextOccupancy = input.contextOccupancy ?? null
  const connectionId = input.selectedModelChoice?.connectionId
  if (input.bindTo === "conversation") {
    return contextOccupancy && contextOccupancy.kind === "retained_context" && contextOccupancy.precision === "exact"
      && contextOccupancy.source === "provider_reported" ? contextOccupancy : null
  }
  if (
    !contextOccupancy
    || !connectionId
    || contextOccupancy.kind !== "retained_context"
    || contextOccupancy.precision !== "exact"
    || contextOccupancy.source !== "provider_reported"
    || contextOccupancy.selectedModelId !== input.selectedModelId
    || contextOccupancy.connectionId !== connectionId
    || (isCodevalancheAgentDefaultRunChoice(input.selectedModelChoice)
      ? contextOccupancy.modelChoice?.harnessId !== input.selectedModelChoice.harnessId || contextOccupancy.modelChoice?.driverId !== input.selectedModelChoice.driverId
      : Boolean(contextOccupancy.modelChoice))
  ) return null
  return contextOccupancy
}

export function formatExactContextTokens(tokens: number, locale = readCodevalancheStudioFormattingLocale()): string {
  return Math.max(0, Math.round(tokens)).toLocaleString(locale)
}
