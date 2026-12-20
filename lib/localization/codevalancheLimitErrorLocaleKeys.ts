export const CODEVALANCHE_LIMIT_ERROR_LOCALE_KEYS = [
  "studio.limits.subscriptionReached",
  "studio.limits.stoppedRun",
  "studio.limits.resumeSameRun",
  "studio.limits.window",
  "studio.limits.stale",
  "studio.limits.undatable",
  "studio.limits.resetsTodayAt",
  "studio.limits.resetsAt",
  "studio.limits.resetPassed",
  "studio.limits.reachedLabel",
] as const

export type CodevalancheLimitErrorLocaleKey = typeof CODEVALANCHE_LIMIT_ERROR_LOCALE_KEYS[number]

export const CODEVALANCHE_LIMIT_ERROR_LOCALE_PLACEHOLDERS = {
  "studio.limits.subscriptionReached": ["provider", "windowClause", "resetClause"],
  "studio.limits.stoppedRun": ["provider", "window"],
  "studio.limits.resumeSameRun": [],
  "studio.limits.window": ["window"],
  "studio.limits.stale": [],
  "studio.limits.undatable": [],
  "studio.limits.resetsTodayAt": ["time"],
  "studio.limits.resetsAt": ["time"],
  "studio.limits.resetPassed": ["time"],
  "studio.limits.reachedLabel": [],
} as const satisfies Readonly<Record<CodevalancheLimitErrorLocaleKey, readonly string[]>>
