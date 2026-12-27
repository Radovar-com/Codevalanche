/** Browser-safe interpretation of quota freshness and reset times. */
export * from "./codevalancheDesktopRateLimitFreshness.ts"
export { buildCodevalancheLimitsPanelModel, readCodevalancheLimitsUsageAnswer, takeUnshownCodevalancheLimitsNotices } from "./codevalancheDesktopLimitsPanelModel.ts"
export type { CodevalancheLimitsProviderCard, CodevalancheLimitsUsageAnswer, CodevalancheLimitsWindowRow } from "./codevalancheDesktopLimitsPanelModel.ts"
export { classifyCodevalancheDesktopRateLimitFreshness, describeCodevalancheDesktopRateLimitReset, formatCodevalancheDesktopRateLimitWindow, resolveCodevalancheDesktopRateLimitWindowName } from "./codevalancheDesktopRateLimitFreshness.ts"
export type { CodevalancheDesktopRateLimitStatus } from "./codevalancheDesktopRateLimitFreshness.ts"
