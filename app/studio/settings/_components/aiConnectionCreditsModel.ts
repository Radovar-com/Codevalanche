import type { UsageClaudeExtra, UsageCodexCredits, UsageFields } from "../../../../lib/generated/contracts/workspace-routes/usage-limits.ts"

/**
 * Owner, 21 Nov 2026: "Limits left" shows the credits the account has, where
 * the provider reports them. Credits stay credits: a count, "Unlimited",
 * "Available" or "None available". Claude's usage credits show whether they are
 * on, the share used and the amounts Claude Code counts in credits (owner,
 * 23 Dec 2026), never an amount of money.
 */
type Translate = (key: string, values?: Record<string, string | number>) => string

export type AiConnectionCreditsRow = { readonly id: "credits" | "extraUsage" | "creditLimit" | "creditsSpent"; readonly label: string; readonly value: string }

/** A reading older than a day says nothing about today's balance. */
const AI_CONNECTION_CREDITS_FRESH_MS = 24 * 60 * 60_000

function record<T>(value: unknown): UsageFields<T> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as UsageFields<T> : null
}
function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) }

export function buildAiConnectionCreditsRows(input: {
  readonly providerId: "codex" | "anthropic-cli"
  readonly credits: unknown
  readonly extraUsage: unknown
  readonly observedAt: number | null
  readonly nowMs: number
  readonly locale: string
  readonly t: Translate
}): AiConnectionCreditsRow[] {
  const fresh = (at: unknown) => finite(at) && at > 0 && at <= input.nowMs && input.nowMs - at <= AI_CONNECTION_CREDITS_FRESH_MS
  const format = (value: number | `${number}`) => {
    try { return new Intl.NumberFormat(input.locale, { maximumFractionDigits: typeof value === "string" ? 32 : 2 }).format(value) }
    catch { return String(value) }
  }
  if (input.providerId === "codex") {
    const credits = record<UsageCodexCredits>(input.credits)
    if (!credits || !fresh(credits.observedAt ?? input.observedAt)) return []
    const balance = typeof credits.balance === "string" && /^\d{1,32}(?:\.\d{1,32})?$/u.test(credits.balance) ? credits.balance as `${number}` : null
    const value = credits.unlimited === true ? input.t("studio.subscriptions.credits.unlimited")
      // Whole credits, never rounded up: "42,341", not "42,341.8924751668".
      : balance !== null ? format(Math.floor(Number(balance)))
        : credits.hasCredits === true ? input.t("studio.subscriptions.extra.available")
          : credits.hasCredits === false ? input.t("studio.subscriptions.credits.none") : null
    return value === null ? [] : [{ id: "credits", label: input.t("studio.subscriptions.credits.balance"), value }]
  }
  const extra = record<UsageClaudeExtra>(input.extraUsage)
  if (!extra || !fresh(extra.observedAt)) return []
  const parts = [extra.enabled === true ? input.t("studio.subscriptions.extra.on") : extra.enabled === false ? input.t("studio.subscriptions.extra.off") : null]
  if (extra.enabled !== false && finite(extra.utilization) && extra.utilization >= 0) {
    parts.push(input.t("studio.subscriptions.extra.percentUsed", { percent: format(extra.utilization) }))
  }
  const value = parts.filter((part): part is string => part !== null).join(" · ")
  const rows: AiConnectionCreditsRow[] = value ? [{ id: "extraUsage", label: input.t("studio.subscriptions.extra.label"), value }] : []
  // An amount Claude Code did not report has no row: it is unknown, not 0.
  const amount = (id: AiConnectionCreditsRow["id"], label: string, count: unknown) => {
    if (finite(count) && count >= 0) rows.push({ id, label: input.t(label), value: format(count) })
  }
  amount("creditLimit", "studio.subscriptions.extra.monthlyLimit", extra.limitCredits)
  amount("creditsSpent", "studio.subscriptions.extra.spent", extra.spentCredits)
  if (extra.outOfCredits === true) rows.push({ id: "credits", label: input.t("studio.subscriptions.credits.balance"), value: input.t("studio.subscriptions.credits.none") })
  else amount("credits", "studio.subscriptions.credits.balance", extra.balanceCredits)
  return rows
}
