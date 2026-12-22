import { translateCodevalancheSettings as settingsT } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { buildAnthropicUsageCardModel, buildProviderRateLimitWindowRows, type AnthropicUsageCardSnapshot, type ProviderRateLimitWindowRow } from "./anthropicUsageCardModel.ts"

export type AiConnectionLimitsLeft = {
  /** Every window the subscription's harness reported, in its own order: "62% left · resets 13:40". */
  readonly rows: readonly ProviderRateLimitWindowRow[]
  /** Claude Code's own word that a window is used up or nearly so, when no row already says it. */
  readonly notice: string | null
  readonly planTierText: string | null
  /**
   * Nothing reported yet. Claude Code reports its windows only after a message
   * (`rate_limit_event`), so its card says when they will show up.
   */
  readonly empty: "after_next_message" | "no_reading" | null
}

/**
 * Your AIs round 2 (owner, 9 Nov 2026, #8): Codex and Claude show the same
 * "Limits left" card. Each window the harness reported on its official channel
 * (Codex `account/rateLimits/read`, Claude Code `rate_limit_event`: five_hour,
 * seven_day, seven_day_<model>), named by its length, with what is LEFT and
 * when it resets. Claude Code's local token history is not a limit and is not
 * shown; no window is assumed and no number is made up.
 */
export function buildAiConnectionLimitsLeft(input: {
  readonly providerId: "codex" | "anthropic-cli" | "antigravity"
  readonly usage: AnthropicUsageCardSnapshot | null
  readonly nowMs: number
  readonly translate?: typeof settingsT
}): AiConnectionLimitsLeft {
  const translate = input.translate ?? settingsT
  const rows = buildProviderRateLimitWindowRows({ windows: input.usage?.rateLimitWindows, nowMs: input.nowMs, observedAtMs: input.usage?.rateLimitObservedAt })
    .map(row => {
      // The bar says the same as the text beside it: what is left, so a fresh window is a full bar.
      const left = row.percentValue === null ? null : Math.max(0, 100 - Math.round(row.percentValue))
      return { ...row, percentValue: left, percentText: left === null ? null : translate("settings.aiConnections.limitsPercentLeft", { count: left }) }
    })
  const claude = input.providerId === "anthropic-cli" ? buildAnthropicUsageCardModel({ usage: input.usage, nowMs: input.nowMs, translate }) : null
  // A window Claude Code stopped (and extra usage is not serving it), or warned about without a percentage.
  const notice = claude?.limitNotice ?? claude?.warningNotice ?? null
  const planTierText = input.usage?.planTier?.trim() || null
  return { rows, notice, planTierText,
    empty: rows.length || notice ? null : input.providerId === "anthropic-cli" ? "after_next_message" : "no_reading" }
}
