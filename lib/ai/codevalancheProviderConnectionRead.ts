import type { CodevalancheProviderConnectionStatus } from "./codevalancheProviderConnectionStatus.ts"
import type { CodevalancheConnectionId } from "./codevalancheProviderContracts.ts"
import { resolveCodevalancheProviderDriverAlias, type CodevalancheProviderDriverId } from "./providerIdentity.ts"

export type CodevalancheProviderConnectionEntry = {
  /** Stable opaque handle for (driver, account). Carries no executor and no secret. */
  readonly connectionId: CodevalancheConnectionId
  readonly driverId: CodevalancheProviderDriverId
  /** The provider's current typed connection-status arm, carried verbatim. */
  readonly status: CodevalancheProviderConnectionStatus
  /** The producer-published account name, or null when none was published. */
  readonly accountRef: string | null
}

/**
 * The single current connection for one driver, or null.
 *
 * Null both when the driver has no entry and when it has several: returning
 * one of several would silently choose the account a run binds to, and
 * choosing is a later decision with its own authority, not a read.
 */
export function readCodevalancheProviderConnectionForDriver(
  list: readonly CodevalancheProviderConnectionEntry[],
  driverId: string,
): CodevalancheProviderConnectionEntry | null {
  const resolved = resolveCodevalancheProviderDriverAlias(driverId)
  if (resolved === null) return null
  const matches = list.filter((entry) => entry.driverId === resolved)
  return matches.length === 1 ? matches[0]! : null
}
