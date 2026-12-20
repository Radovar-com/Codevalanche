import { deriveCodevalancheProviderConnection } from "./codevalancheProviderConnectionDerivation.ts"
import {
  buildCodevalancheProviderConnectionChecking,
  buildCodevalancheProviderConnectionUnavailable,
  deriveCodevalancheProviderConnectionStatusFromRuntimeStatus,
  type CodevalancheProviderConnectionStatus,
  type CodevalancheProviderRuntimeStatusLike,
} from "./codevalancheProviderConnectionStatus.ts"
import type { CodevalancheConnectionId } from "./codevalancheProviderContracts.ts"
import {
  CODEVALANCHE_PROVIDER_DRIVER_IDS,
  resolveCodevalancheProviderDriverAlias,
  type CodevalancheProviderDriverId,
} from "./providerIdentity.ts"

/**
 * The central connections list: one uniform row per provider connection,
 * whatever the auth route (Codex/Claude subscriptions, BYOK keys, local
 * runtimes). A pure projection over what producers already publish — the
 * runtime status snapshot and the typed connection-status union derived from
 * it. Nothing here is new evidence.
 *
 * Deliberately absent, because each already has an owner elsewhere:
 * - NO authority: the status arm is carried verbatim; only its producer can
 *   say `runnable`, and this list can never upgrade an arm.
 * - NO executor choice: `readCodevalancheProviderConnectionForDriver` refuses when
 *   several connections exist for one driver rather than picking one.
 * - NO active-connection mutation: there is no setter and no "current" flag;
 *   choosing a connection is a later decision with its own authority.
 *
 * Serialization: every entry is plain JSON data (no undefined-valued fields,
 * no functions), so the list survives a JSON round-trip unchanged. Mobile
 * consumes it over the wire.
 *
 * This module consumes the connection-id derivation (node:crypto), so like
 * codevalancheProviderConnectionDerivation.ts it is server-side only; client
 * components read the projected list, never this module.
 */

/**
 * A producer status row, structurally extended with the account name a
 * producer may publish alongside it. Codex publishes its JWT-bound account id;
 * Claude publishes a verified account label when the CLI reports one.
 */
type CodevalancheProviderConnectionsRuntimeStatusLike = CodevalancheProviderRuntimeStatusLike & {
  /** A stable account name, or null/absent when the producer cannot name one. */
  readonly accountRef?: string | null
}

export type CodevalancheProviderConnectionsInput = {
  readonly runtimeProviderStatuses?:
    | readonly CodevalancheProviderConnectionsRuntimeStatusLike[]
    | null
  /**
   * The driver universe to project, in list order. Defaults to every driver
   * this build registers. Alias spellings canonicalize and deduplicate; an id
   * that names no registered driver names no connection and yields no entry
   * (unknown ids stay on the status surfaces as `unknown-driver`).
   */
  readonly driverIds?: readonly string[]
}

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
 * Build the central connections list.
 *
 * A driver may publish several account rows. They deduplicate only by the
 * opaque ConnectionId; the read helper refuses to choose between them.
 */
export function listCodevalancheProviderConnections(
  input: CodevalancheProviderConnectionsInput,
): readonly CodevalancheProviderConnectionEntry[] {
  const statuses = input.runtimeProviderStatuses ?? []
  const entries: CodevalancheProviderConnectionEntry[] = []
  const seenDrivers = new Set<CodevalancheProviderDriverId>()
  for (const rawDriverId of input.driverIds ?? CODEVALANCHE_PROVIDER_DRIVER_IDS) {
    const driverId = resolveCodevalancheProviderDriverAlias(rawDriverId)
    if (driverId === null || seenDrivers.has(driverId)) continue
    seenDrivers.add(driverId)

    // Exact-id match, in parity with
    // deriveCodevalancheProviderConnectionStatusFromRuntimeStatusList: producers
    // publish canonical ids, and a row under any other spelling is absence.
    // Absence is unknown and grants nothing.
    const rows = statuses.filter((status) => status.providerId === driverId)
    const projected = (rows.length > 0 ? rows : [null]).map((row) => {
      const status = row
        ? deriveCodevalancheProviderConnectionStatusFromRuntimeStatus(row)
        : buildCodevalancheProviderConnectionChecking(driverId, "no-evidence")
      const accountRef = typeof row?.accountRef === "string" && row.accountRef.trim().length > 0
        ? row.accountRef.trim()
        : null
      const { connectionId } = deriveCodevalancheProviderConnection({
        driverId,
        accountRef,
        // Rotation invalidates sessions, not the stable account identity.
        credentialScope: "",
      })
      return { connectionId, driverId, status, accountRef }
    })
    const byConnectionId = new Map<CodevalancheConnectionId, CodevalancheProviderConnectionEntry[]>()
    for (const entry of projected) {
      const bucket = byConnectionId.get(entry.connectionId) ?? []
      bucket.push(entry)
      byConnectionId.set(entry.connectionId, bucket)
    }
    for (const [connectionId, bucket] of [...byConnectionId].sort(([left], [right]) =>
      String(left).localeCompare(String(right)))) {
      const first = bucket[0]!
      const conflict = bucket.some((entry) => JSON.stringify(entry) !== JSON.stringify(first))
      entries.push(conflict
        ? {
            connectionId,
            driverId,
            accountRef: first.accountRef,
            status: buildCodevalancheProviderConnectionUnavailable({
              providerId: driverId,
              code: "connection_id_conflict",
              message: "Conflicting current status rows named the same provider connection.",
            }),
          }
        : first)
    }
  }
  return entries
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
