import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheSettingsTranslationKey } from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"

/**
 * Where a subscription's limits come from (owner, 8 Nov 2026, Your AIs part 4).
 * Only subscriptions have a limits card; a key or a model on this PC has none.
 *
 * - Codex and Claude Code report their windows through their own official
 *   channel (Codex: app-server `account/rateLimits/read`; Claude Code:
 *   `rate_limit_event` after a turn). Their card shows exactly those windows.
 * - Gemini CLI, Kimi Code, the Z.ai Coding Plan and Grok Build publish no
 *   reading another app may use: Gemini CLI has only `/stats` for its own
 *   session, Kimi only its `/usage` command and console, Z.ai only its web
 *   page, xAI no published limit at all. The card says so and links to the
 *   provider's own page; it never guesses a window or reads a private API.
 *   It also says which windows the plan has, as the provider's own
 *   documentation states them (owner, 8 Nov 2026: "know which limits we show"),
 *   without a number it cannot read:
 *   - Z.ai (docs.z.ai/devpack): a 5-hour limit and a weekly limit;
 *   - Kimi (kimi.com help, Kimi Code benefits): a rolling 5 hours and a
 *     monthly total, plus a weekly limit on older plans;
 *   - Gemini CLI (geminicli.com quota page): requests per day;
 *   - Grok Build: xAI publishes none.
 */
export type AiConnectionLimitsSource =
  | Readonly<{ kind: "reported" }>
  /** f94 (21 Nov 2026): Antigravity's quota, read from Google with its own sign-in. */
  | Readonly<{ kind: "antigravity" }>
  | Readonly<{ kind: "not_shared"; name: string; url: string; plan: CodevalancheSettingsTranslationKey }>

export const AI_CONNECTION_LIMITS_PAGES = {
  gemini: { name: "Gemini", url: "https://geminicli.com/docs/resources/quota-and-pricing/", plan: "settings.aiConnections.limitsPlanGemini" },
  zai: { name: "Z.ai", url: "https://z.ai/manage-apikey/subscription", plan: "settings.aiConnections.limitsPlanZai" },
  kimi: { name: "Kimi", url: "https://www.kimi.com/code/docs/en/kimi-code/membership", plan: "settings.aiConnections.limitsPlanKimi" },
  grok: { name: "Grok", url: "https://grok.com/", plan: "settings.aiConnections.limitsPlanGrok" },
} as const satisfies Record<string, { name: string; url: string; plan: CodevalancheSettingsTranslationKey }>

export function describeAiConnectionLimitsSource(entry: CodevalancheConfiguredConnection): AiConnectionLimitsSource | null {
  if (entry.kind === "api_key" || entry.kind === "local" || entry.method === "api_key") return null
  if (entry.kind === "managed_account" || entry.kind === "native_account") {
    if ((entry.driverId === "codex" || entry.driverId === "anthropic-cli") && entry.method === "official_login") return { kind: "reported" }
    if (entry.kind !== "native_account") return null
    const page = entry.driverId === "gemini" ? AI_CONNECTION_LIMITS_PAGES.gemini
      : entry.driverId === "zai-plan" ? AI_CONNECTION_LIMITS_PAGES.zai
        : entry.driverId === "kimi" ? AI_CONNECTION_LIMITS_PAGES.kimi : null
    return page ? { kind: "not_shared", ...page } : null
  }
  if (entry.kind === "external_agent" && entry.method === "official_login") {
    const agent = entry.externalAgent?.agentId
    if (agent === "dedicated:antigravity") return { kind: "antigravity" }
    const page = agent === "dedicated:kimi-code" ? AI_CONNECTION_LIMITS_PAGES.kimi
      : agent === "dedicated:grok-build" ? AI_CONNECTION_LIMITS_PAGES.grok : null
    return page ? { kind: "not_shared", ...page } : null
  }
  return null
}
