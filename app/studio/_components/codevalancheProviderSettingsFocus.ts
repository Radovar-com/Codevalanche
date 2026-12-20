/**
 * codevalancheProviderSettingsFocus.ts
 *
 * WHERE Settings > Providers lands when a subscription ring opens it (owner,
 * 14 Oct 2026: "Details takes you to Settings with that provider's accordion
 * open, focused on the connected subscription"). A ring, or Details in its
 * card, leaves a request here just before it opens Settings; the Providers
 * section takes it once it is mounted and on screen, or the moment it arrives
 * when the section is already showing. The section does the DOM work
 * (`codevalancheProviderSettingsReveal.ts`); this module only carries the
 * request across, so the rings stay free of Settings code.
 *
 * One request at a time: a newer one replaces an older one, a taken one is
 * gone, and one nobody took within the TTL is dropped. A click whose Settings
 * never reached Providers must not make a later, unrelated visit jump.
 *
 * Client-side and module-scoped on purpose, like the subscription usage store:
 * one window has one Settings dialog.
 */

import type { CodevalancheSubscriptionProvider } from "./codevalancheSubscriptionAccounts.ts"

/** The provider card, by its `data-provider-family`. */
type CodevalancheProviderSettingsFocusFamily = "anthropic" | "openai"

export type CodevalancheProviderSettingsFocusTarget = {
  readonly family: CodevalancheProviderSettingsFocusFamily
  /**
   * The account row's `data-provider-peer`: "default" for the account the CLI
   * is signed in as, otherwise the additional account's profile id.
   */
  readonly peerId: string
}

/** Settings draws the primary subscription account's row under this id. */
export const CODEVALANCHE_PROVIDER_SETTINGS_PRIMARY_PEER_ID = "default"

/** A request older than this is stale: whatever opened Settings did not reach Providers. */
export const CODEVALANCHE_PROVIDER_SETTINGS_FOCUS_TTL_MS = 15_000

function familyOf(provider: CodevalancheSubscriptionProvider): CodevalancheProviderSettingsFocusFamily | null {
  switch (provider) {
    case "claude": return "anthropic"
    case "codex": return "openai"
    default: return null
  }
}

/**
 * A ring's key ("claude:main", "codex:<profileId>"; see
 * `assembleCodevalancheSubscriptionAccounts`) as the card and row Settings
 * draws for that account. Null for a key of another provider or with no account.
 */
export function resolveCodevalancheProviderSettingsFocusTarget(ring: {
  readonly provider: CodevalancheSubscriptionProvider
  readonly key: string
}): CodevalancheProviderSettingsFocusTarget | null {
  const family = familyOf(ring.provider)
  const prefix = `${ring.provider}:`
  if (!family || !ring.key.startsWith(prefix)) return null
  const account = ring.key.slice(prefix.length)
  if (account.length === 0) return null
  return { family, peerId: account === "main" ? CODEVALANCHE_PROVIDER_SETTINGS_PRIMARY_PEER_ID : account }
}

let pending: { readonly target: CodevalancheProviderSettingsFocusTarget; readonly requestedAtMs: number } | null = null
const listeners = new Set<() => void>()

/** Leave a request for Providers, replacing any earlier one, and tell a mounted section. */
export function requestCodevalancheProviderSettingsFocus(
  target: CodevalancheProviderSettingsFocusTarget,
  nowMs: number = Date.now(),
): void {
  pending = { target, requestedAtMs: nowMs }
  for (const listener of [...listeners]) listener()
}

/** The request, once: taking it clears it. Null when there is none or it went stale. */
export function takeCodevalancheProviderSettingsFocus(nowMs: number = Date.now()): CodevalancheProviderSettingsFocusTarget | null {
  const current = pending
  pending = null
  if (!current) return null
  return nowMs - current.requestedAtMs > CODEVALANCHE_PROVIDER_SETTINGS_FOCUS_TTL_MS ? null : current.target
}

/** Called on every new request; returns the unsubscribe. */
export function subscribeCodevalancheProviderSettingsFocus(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
