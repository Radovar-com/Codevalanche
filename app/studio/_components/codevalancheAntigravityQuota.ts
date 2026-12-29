import { isRecord } from "../../../lib/isRecord.ts"
import type { UsageFields, UsageRow, UsageWindow } from "../../../lib/generated/contracts/workspace-routes/usage-limits.ts"

export type AntigravityQuotaSnapshot = {
  readonly product: "antigravity"
  readonly observedAt: string
  readonly buckets: readonly AntigravityQuotaBucket[]
  readonly simulated?: true
}

type AntigravityQuotaBucket = {
  readonly id: string
  readonly remainingFraction: number | null
  readonly resetAt: string | null
}

function readTimestamp(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null
}

function isoFromMs(value: unknown): string | null {
  if (typeof value !== "number" || !(value > 0)) return null
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

/**
 * The installed app's own reading (f94): the `antigravity` usage row the
 * native route files after asking Google, as a quota snapshot. Before this
 * the sidebar ring read only the demo's `antigravityQuota`, so an installed
 * app never showed Antigravity (owner, 21 Nov 2026).
 */
export function readAntigravityQuotaFromUsageRow(row: unknown): AntigravityQuotaSnapshot | null {
  if (!isRecord(row)) return null
  const { rateLimitWindows, rateLimitObservedAt: observedMs }: UsageFields<UsageRow> = row
  if (!Array.isArray(rateLimitWindows)) return null
  const observedAt = isoFromMs(observedMs)
  if (!observedAt) return null
  const buckets = rateLimitWindows.flatMap((window: unknown) => {
    if (!isRecord(window)) return []
    const { windowName, usedPercent: used, resetsAt }: UsageFields<UsageWindow> = window
    if (typeof windowName !== "string") return []
    return [{
      id: windowName,
      remainingFraction: typeof used === "number" && Number.isFinite(used) ? Math.min(1, Math.max(0, 1 - used / 100)) : null,
      resetAt: typeof resetsAt === "number" ? isoFromMs(resetsAt * 1000) : null,
    }]
  })
  return readAntigravityQuotaSnapshot({ product: "antigravity", observedAt, buckets })
}

/** Project the quota fields only. The CLI's session and account metadata stay private. */
export function readAntigravityQuotaSnapshot(value: unknown): AntigravityQuotaSnapshot | null {
  if (!isRecord(value) || value.product !== "antigravity" || !Array.isArray(value.buckets)) return null
  const observedAt = readTimestamp(value.observedAt)
  if (!observedAt) return null
  const buckets = new Map<string, AntigravityQuotaBucket>()
  for (const row of value.buckets.slice(0, 32)) {
    if (!isRecord(row) || typeof row.id !== "string" || !/^[a-z][a-z0-9_-]{0,79}$/u.test(row.id) || row.disabled === true) continue
    const fraction = row.remainingFraction
    const remainingFraction = typeof fraction === "number" && fraction >= 0 && fraction <= 1 ? fraction : null
    const resetAt = readTimestamp(row.resetAt)
    if (remainingFraction !== null || resetAt !== null) buckets.set(row.id, { id: row.id, remainingFraction, resetAt })
  }
  return buckets.size > 0 ? { product: "antigravity", observedAt, buckets: Array.from(buckets.values()),
    ...(value.simulated === true ? { simulated: true } : {}) } : null
}
