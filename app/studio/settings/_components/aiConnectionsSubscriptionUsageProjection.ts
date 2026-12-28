import { CodevalancheConfiguredConnectionSchema, type CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import { projectCodevalancheProviderConnectionUsage } from "./providerConnectionUsageProjection.ts"
import { CodevalancheUsageDefaultSourceBindingSchema } from "../../../../lib/ai/codevalancheUsageSourceBinding.ts"
import type { UsageAnswer, UsageFields, UsageLocal, UsageRow, UsageWindow } from "../../../../lib/generated/contracts/workspace-routes/usage-limits.ts"
import type { AnthropicUsageCardSnapshot, ProviderRateLimitWindowSnapshot } from "./anthropicUsageCardModel.ts"

export type AiConnectionsSubscriptionUsageTarget = {
  readonly key: string
  readonly providerId: "codex" | "anthropic-cli"
  readonly legacyConnectionId: string
  readonly managed: boolean
  readonly configuredConnectionId: string
  readonly authenticationGeneration: string | null
}
export type AiConnectionsSubscriptionUsageReading = {
  readonly usage: AnthropicUsageCardSnapshot | null
  /** Codex's credit reading and Claude's extra usage, as the route filed them; shown as credits, never money. */
  readonly supplement?: { readonly credits: unknown; readonly extraUsage: unknown }
}
function withSupplement(reading: AiConnectionsSubscriptionUsageReading, extra: AiConnectionsSubscriptionUsageReading["supplement"]): AiConnectionsSubscriptionUsageReading {
  return extra ? { ...reading, supplement: extra } : reading
}
function supplement(row: UsageFields<UsageRow> | null): AiConnectionsSubscriptionUsageReading["supplement"] {
  return row && (row.rateLimitCredits != null || row.extraUsage != null) ? { credits: row.rateLimitCredits ?? null, extraUsage: row.extraUsage ?? null } : undefined
}

/** Presentation only. Quota never supplies a missing authentication or source identity. */
export function resolveAiConnectionsSubscriptionUsageTarget(entry: CodevalancheConfiguredConnection, profileKey: string | null): AiConnectionsSubscriptionUsageTarget | null {
  const parsed = CodevalancheConfiguredConnectionSchema.safeParse(entry)
  if (!profileKey || !parsed.success) return null
  const row = parsed.data, verification = row.verification
  if ((row.kind !== "managed_account" && row.kind !== "native_account") || row.method !== "official_login"
    || (row.driverId !== "codex" && row.driverId !== "anthropic-cli") || !row.legacyConnectionId
    || row.harnessId !== (row.driverId === "codex" ? "codex" : "claude-code")
    || row.stateVector.freshness !== "current" || row.stateVector.credential.saved.state !== "saved"
    || row.stateVector.credential.saved.freshness !== "current"
    || ["missing", "pending", "expired"].includes(row.stateVector.auth.state)) return null
  return { providerId: row.driverId, legacyConnectionId: row.legacyConnectionId, managed: row.kind === "managed_account",
    configuredConnectionId: row.connectionId, authenticationGeneration: verification?.receipt.state === "verified"
      && verification.receipt.facet === "authentication" && row.stateVector.auth.freshness === "current"
      ? verification.descriptiveVerificationContext.authorityGeneration : null,
    key: JSON.stringify([profileKey, row.connectionId, row.kind, row.profileId, row.legacyConnectionId, row.managedConfiguration ?? null, verification]) }
}

function record<T = Record<string, unknown>>(value: unknown): T | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as T : null
}
function text(value: unknown): string | null { return typeof value === "string" && value.trim() ? value.trim() : null }
function number(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) ? value : null }
function windows(value: unknown): ProviderRateLimitWindowSnapshot[] {
  return Array.isArray(value) ? value.flatMap(candidate => {
    const row = record<UsageFields<UsageWindow>>(candidate)
    return row ? [{ windowName: text(row.windowName), windowMinutes: number(row.windowMinutes), resetsAt: number(row.resetsAt), usedPercent: number(row.usedPercent), observedAt: number(row.observedAt) }] : []
  }) : []
}
function usage(value: UsageFields<UsageRow> | null): AnthropicUsageCardSnapshot | null {
  if (!value) return null
  return { fiveHourStatus: text(value.fiveHourStatus), fiveHourResetsAt: number(value.fiveHourResetsAt), rateLimitType: text(value.rateLimitType),
    rateLimitObservedAt: number(value.rateLimitObservedAt), isUsingOverage: typeof value.isUsingOverage === "boolean" ? value.isUsingOverage : null,
    rateLimitWindows: windows(value.rateLimitWindows), planTier: text(value.planTier), lastTurnInputTokens: number(value.lastTurnInputTokens),
    lastTurnOutputTokens: number(value.lastTurnOutputTokens), lastTurnCacheReadInputTokens: number(value.lastTurnCacheReadInputTokens),
    lastTurnCacheCreationInputTokens: number(value.lastTurnCacheCreationInputTokens) }
}
/** The route owns credential binding and the Codex local/store merge. Peers never borrow either default namespace. */
export function projectAiConnectionsSubscriptionUsage(target: AiConnectionsSubscriptionUsageTarget, payload: unknown): AiConnectionsSubscriptionUsageReading {
  const empty = { usage: null }, body = record<UsageFields<UsageAnswer>>(payload)
  if (body?.ok !== true) return empty
  const projected = projectCodevalancheProviderConnectionUsage<unknown>({ providers: record(body.providers) ?? undefined,
    connections: (record(body.connections) ?? undefined) as Record<string, Record<string, unknown>> | undefined }, target.providerId)
  const selected = record<UsageFields<UsageRow>>(target.managed ? projected.connections[target.legacyConnectionId] : projected.provider)
  if (selected && ((selected.connectionId != null && selected.connectionId !== target.legacyConnectionId)
    || (selected.providerId != null && selected.providerId !== target.providerId))) return empty
  if (target.managed) return withSupplement({ usage: usage(selected) }, supplement(selected))
  const binding = CodevalancheUsageDefaultSourceBindingSchema.safeParse(record(body.defaultSourceBindings)?.[target.providerId])
  if (!binding.success || binding.data.configuredConnectionId !== target.configuredConnectionId || binding.data.legacyConnectionId !== target.legacyConnectionId
    || target.authenticationGeneration !== null && binding.data.authenticationGeneration !== target.authenticationGeneration) return empty
  const local = record<UsageFields<UsageRow>>(record<UsageFields<UsageLocal>>(body.local)?.[target.providerId])
  const reading = binding.data.storedUsageBound ? usage(selected) : null
  const extra = binding.data.storedUsageBound ? supplement(selected) : undefined
  if (target.providerId === "codex") {
    const ownWindows = windows(local?.rateLimitWindows)
    return withSupplement({ usage: ownWindows.length ? { ...reading, rateLimitWindows: ownWindows } : reading }, extra)
  }
  // Your AIs round 2 (#8): Claude's card shows the windows Claude Code reported, never its local token history.
  return withSupplement({ usage: reading }, extra)
}

export type AntigravityUsageReading = { readonly usage: AnthropicUsageCardSnapshot | null }
/**
 * f94: Antigravity's row, filed by the route under `antigravity` and bound to
 * the Google account Antigravity is signed in with. No row, no reading.
 */
export function readAntigravityUsage(payload: unknown): AntigravityUsageReading {
  const body = record<UsageFields<UsageAnswer>>(payload)
  if (body?.ok !== true) return { usage: null }
  const row = record<UsageFields<UsageRow>>(record(body.providers)?.antigravity)
  const reading = usage(row)
  return { usage: reading && reading.rateLimitWindows?.length ? reading : null }
}
