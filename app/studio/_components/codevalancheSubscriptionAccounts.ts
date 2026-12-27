import type { DesktopUsage } from "../../../lib/generated/contracts/desktop-usage.ts"
/**
 * codevalancheSubscriptionAccounts.ts
 *
 * WHICH subscription accounts get a ring, decided from facts the app already
 * publishes and nothing else. Pure, so a test can run every case.
 *
 * A ring is drawn for a CONNECTED subscription account, so "connected" has to
 * come from a source that can say "not any more":
 *
 *   - the PRIMARY account of each provider (the one the CLI is signed in as on
 *     this computer) is connected when the runtime inventory's status for it is
 *     runnable. The usage row cannot decide this: the Claude row survives a
 *     sign-out (nothing can prove it belongs to another account), and a row's
 *     presence has never meant "signed in".
 *   - an ADDITIONAL account (a managed profile, one isolated home per account)
 *     is connected when its accounts route says it is signed in and it has a
 *     connection id to look its reading up by.
 *
 * Readings come from the usage payload's two namespaces and are never borrowed
 * across them: the provider row describes the primary account, and a peer is
 * addressable only by its exact connection id. A connected account with no
 * reading is still an account - its ring is drawn empty, not left out and not
 * filled in with someone else's numbers.
 */

import type { UsageAnswer, UsagePart, UsageRow } from "../../../lib/generated/contracts/workspace-routes/usage-limits.ts"
import type { ProviderRateLimitWindowSnapshot } from "../settings/_components/anthropicUsageCardModel.ts"
import { projectCodevalancheProviderConnectionUsage } from "../settings/_components/providerConnectionUsageProjection.ts"
import type { AntigravityQuotaSnapshot } from "./codevalancheAntigravityQuota.ts"

export type CodevalancheSubscriptionProvider = "claude" | "codex"

const CODEVALANCHE_SUBSCRIPTION_DRIVER_IDS = {
  claude: "anthropic-cli",
  codex: "codex",
} as const satisfies Record<CodevalancheSubscriptionProvider, string>

export type CodevalancheSubscriptionDriverId =
  (typeof CODEVALANCHE_SUBSCRIPTION_DRIVER_IDS)[CodevalancheSubscriptionProvider]

/** The part of a usage row a ring reads. */
type CodevalancheSubscriptionUsageRow = UsagePart<UsageRow, {
  readonly connectionId?: string | null
  readonly planTier?: string | null
  readonly rateLimitObservedAt?: number | null
  readonly rateLimitWindows?: readonly ProviderRateLimitWindowSnapshot[] | null
  readonly rateLimitCredits?: unknown
  readonly extraUsage?: unknown
  readonly isUsingOverage?: unknown
  readonly overageStatus?: unknown
  readonly overageResetsAt?: unknown
  readonly limitStatusObservedAt?: unknown
}>

/** `GET /api/codevalanche-desktop/usage`, as far as a ring reads it. */
export type CodevalancheSubscriptionUsagePayload = Partial<Pick<
  DesktopUsage<CodevalancheSubscriptionUsageRow>, "codexResetCredits" | "providers" | "connections"
>> & {
  readonly antigravityQuota?: AntigravityQuotaSnapshot | null
} & UsagePart<UsageAnswer, {
  readonly codexResetCredits?: unknown
  readonly providers?: Readonly<Record<string, CodevalancheSubscriptionUsageRow | undefined>>
  readonly connections?: Readonly<Record<string, Readonly<Record<string, CodevalancheSubscriptionUsageRow | undefined>> | undefined>>
}>

/** One provider's runtime status from the runtime inventory. */
export type CodevalancheSubscriptionRuntimeStatus = {
  readonly status?: string | null
  readonly authMode?: string | null
  /** The typed connection union, when the producer attached one. */
  readonly connection?: { readonly kind?: string | null } | null
}

/** An additional-account row from `claude/accounts` or `codex/accounts`. */
export type CodevalancheSubscriptionPeerRow = {
  readonly profileId?: string | null
  readonly alias?: string | null
  readonly email?: string | null
  readonly connectionId?: string | null
  readonly signedIn?: boolean | null
  readonly planTier?: string | null
}

export type CodevalancheSubscriptionFacts = {
  readonly usage: CodevalancheSubscriptionUsagePayload | null
  /**
   * The inventory's runtime status per provider. `null` as a whole means the
   * inventory has not been read; a null entry means it was read and named no
   * runtime for that provider. Neither connects anything.
   */
  readonly runtime: Readonly<Partial<Record<CodevalancheSubscriptionProvider, CodevalancheSubscriptionRuntimeStatus | null>>> | null
  readonly peers: Readonly<Partial<Record<CodevalancheSubscriptionProvider, readonly CodevalancheSubscriptionPeerRow[] | null>>>
}

export type CodevalancheSubscriptionAccount = {
  /** Stable across refreshes: "claude:main", "codex:<profileId>". */
  readonly key: string
  readonly provider: CodevalancheSubscriptionProvider
  readonly driverId: CodevalancheSubscriptionDriverId
  readonly connectionId: string | null
  /** An additional account's own name; null for the primary account. */
  readonly alias: string | null
  readonly planTier: string | null
  readonly windows: readonly ProviderRateLimitWindowSnapshot[]
  /** When the row last saw a limit signal; dates windows that carry no stamp. */
  readonly observedAtMs: number | null
  readonly supplementalUsage?:
    | { readonly provider: "codex"; readonly credits: unknown; readonly savedResets: unknown }
    | { readonly provider: "claude"; readonly extraUsage: unknown; readonly isUsingOverage: unknown;
        readonly status: unknown; readonly resetsAt: unknown; readonly statusObservedAt: unknown }
}

export const EMPTY_CODEVALANCHE_SUBSCRIPTION_FACTS: CodevalancheSubscriptionFacts = {
  usage: null,
  runtime: null,
  peers: {},
}

/**
 * Runnable, and not an API key. The inventory can attach a typed connection
 * union; like everywhere else in the app it may DENY beyond `status` but never
 * grant beyond it.
 */
export function isCodevalancheSubscriptionRuntimeConnected(
  runtime: CodevalancheSubscriptionRuntimeStatus | null | undefined,
): boolean {
  if (!runtime || runtime.status !== "ready") return false
  const kind = runtime.connection?.kind
  if (typeof kind === "string" && kind !== "runnable") return false
  // A key is not a subscription: it has no windows and is billed per token.
  return runtime.authMode !== "api_key"
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function accountFromRow(input: {
  key: string
  provider: CodevalancheSubscriptionProvider
  connectionId: string | null
  alias: string | null
  row: CodevalancheSubscriptionUsageRow | null | undefined
  savedResets?: unknown
  fallbackPlanTier?: string | null
}): CodevalancheSubscriptionAccount {
  const windows = Array.isArray(input.row?.rateLimitWindows)
    ? input.row!.rateLimitWindows!.filter((window): window is ProviderRateLimitWindowSnapshot =>
      window !== null && typeof window === "object")
    : []
  return {
    key: input.key,
    provider: input.provider,
    driverId: CODEVALANCHE_SUBSCRIPTION_DRIVER_IDS[input.provider],
    connectionId: input.connectionId,
    alias: input.alias,
    planTier: text(input.row?.planTier) ?? text(input.fallbackPlanTier),
    windows,
    observedAtMs: finiteNumber(input.row?.rateLimitObservedAt),
    supplementalUsage: input.provider === "codex"
      ? { provider: "codex", credits: input.row?.rateLimitCredits, savedResets: input.savedResets }
      : { provider: "claude", extraUsage: input.row?.extraUsage, isUsingOverage: input.row?.isUsingOverage,
          status: input.row?.overageStatus, resetsAt: input.row?.overageResetsAt, statusObservedAt: input.row?.limitStatusObservedAt },
  }
}

/** Claude first, Codex second; within a provider the primary account leads. */
export function assembleCodevalancheSubscriptionAccounts(
  facts: CodevalancheSubscriptionFacts,
): CodevalancheSubscriptionAccount[] {
  const accounts: CodevalancheSubscriptionAccount[] = []
  for (const provider of ["claude", "codex"] as const) {
    const driverId = CODEVALANCHE_SUBSCRIPTION_DRIVER_IDS[provider]
    const seenConnectionIds = new Set<string>()

    // The same two-namespace reading the Settings cards use: the provider row is the primary account, a peer is
    // addressable only by its exact connection id, and neither falls back to the other.
    const projected = projectCodevalancheProviderConnectionUsage<CodevalancheSubscriptionUsageRow>(facts.usage ?? {}, driverId)
    const primaryRow = projected.provider
    if (isCodevalancheSubscriptionRuntimeConnected(facts.runtime?.[provider])) {
      const connectionId = text(primaryRow?.connectionId)
      if (connectionId) seenConnectionIds.add(connectionId)
      accounts.push(accountFromRow({
        key: `${provider}:main`, provider, connectionId, alias: null, row: primaryRow,
        savedResets: provider === "codex" ? facts.usage?.codexResetCredits : undefined,
      }))
    }

    for (const peer of facts.peers[provider] ?? []) {
      const connectionId = text(peer?.connectionId)
      const profileId = text(peer?.profileId)
      // Not signed in, or no id to look a reading up by: not a connected account.
      if (peer?.signedIn !== true || !connectionId || !profileId) continue
      // The same account seen twice (also the primary) is one ring.
      if (seenConnectionIds.has(connectionId)) continue
      seenConnectionIds.add(connectionId)
      accounts.push(accountFromRow({
        key: `${provider}:${profileId}`,
        provider,
        connectionId,
        alias: text(peer.email) ?? text(peer.alias),
        row: projected.connections[connectionId] ?? null,
        fallbackPlanTier: peer.planTier,
      }))
    }
  }
  return accounts
}
