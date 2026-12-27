import type { UsageAnswer, UsageFields, UsageRow, UsageWindow } from "../../generated/contracts/workspace-routes/usage-limits.ts"
import { isRecord } from "../../isRecord.ts"

/** The account's row and its first window with a figure, under the names the limits reader receives. */
export function readOnboardingUsageWindow(usage: unknown, providerId: string) {
  const answer: UsageFields<UsageAnswer> = isRecord(usage) ? usage : {}
  const providers = isRecord(answer.providers) ? answer.providers : null
  const row: UsageFields<UsageRow> | null = providers && isRecord(providers[providerId]) ? providers[providerId] : null
  const windows: UsageFields<UsageWindow>[] = row && Array.isArray(row.rateLimitWindows) ? row.rateLimitWindows.filter(isRecord) : []
  return { row, window: windows.find((entry) => typeof entry.usedPercent === "number") ?? null }
}
