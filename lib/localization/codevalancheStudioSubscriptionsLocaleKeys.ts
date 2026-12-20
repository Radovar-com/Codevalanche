/**
 * The words of the subscription rings (the small gauges at the foot of the pane
 * bar: one per connected Claude or Codex subscription account) and of the card
 * that opens beside them.
 *
 * Kept beside `codevalancheStudioLocaleKeys.ts` rather than inside it, like the
 * hardcoded-copy register: it is spread into that list as one contiguous block,
 * and its placeholders are declared through it, like every other Studio key.
 *
 * Durations are authored per language as short unit spellings ("3h 51m",
 * "1d 12h" in English), never assembled in code, so each language puts its own
 * unit words and spacing in. Percentages are whole numbers computed in code.
 */
export const CODEVALANCHE_STUDIO_SUBSCRIPTIONS_LOCALE_KEYS = [
  "studio.subscriptions.groupLabel",
  "studio.subscriptions.credits.balance",
  "studio.subscriptions.credits.none",
  "studio.subscriptions.credits.unlimited",
  "studio.subscriptions.credits.savedResets",
  "studio.subscriptions.extra.label",
  "studio.subscriptions.extra.inUse",
  "studio.subscriptions.extra.available",
  "studio.subscriptions.extra.off",
  "studio.subscriptions.extra.on",
  "studio.subscriptions.extra.percentUsed",
  "studio.subscriptions.provider.claude",
  "studio.subscriptions.provider.codex",
  "studio.subscriptions.account.main",
  "studio.subscriptions.window.fiveHourInner",
  "studio.subscriptions.window.weeklyOuter",
  "studio.subscriptions.window.other",
  "studio.subscriptions.percentLeft",
  "studio.subscriptions.resetsIn",
  "studio.subscriptions.duration.days",
  "studio.subscriptions.duration.daysHours",
  "studio.subscriptions.duration.hours",
  "studio.subscriptions.duration.hoursMinutes",
  "studio.subscriptions.duration.minutes",
  "studio.subscriptions.pace.reserve",
  "studio.subscriptions.pace.deficit",
  "studio.subscriptions.pace.onPace",
  "studio.subscriptions.pace.lasts",
  "studio.subscriptions.pace.runsOut",
  "studio.subscriptions.pace.exhausted",
  "studio.subscriptions.updatedAgo",
  "studio.subscriptions.noReading",
  "studio.subscriptions.ring.name",
  "studio.subscriptions.ring.nameWithAccount",
  "studio.subscriptions.ring.fiveHour",
  "studio.subscriptions.ring.weekly",
  "studio.subscriptions.ring.pair",
  "studio.subscriptions.ring.stale",
  "studio.subscriptions.ring.noReading",
  "studio.subscriptions.details",
  "studio.subscriptions.simulated",
  "studio.subscriptions.shownInRing",
] as const

/** The placeholders each of these messages carries, exactly. */
export const CODEVALANCHE_STUDIO_SUBSCRIPTIONS_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
  "studio.subscriptions.extra.percentUsed": ["percent"],
  "studio.subscriptions.percentLeft": ["percent"],
  "studio.subscriptions.resetsIn": ["duration"],
  "studio.subscriptions.duration.days": ["days"],
  "studio.subscriptions.duration.daysHours": ["days", "hours"],
  "studio.subscriptions.duration.hours": ["hours"],
  "studio.subscriptions.duration.hoursMinutes": ["hours", "minutes"],
  "studio.subscriptions.duration.minutes": ["minutes"],
  "studio.subscriptions.pace.reserve": ["percent"],
  "studio.subscriptions.pace.deficit": ["percent"],
  "studio.subscriptions.pace.runsOut": ["duration"],
  "studio.subscriptions.updatedAgo": ["age"],
  "studio.subscriptions.ring.name": ["provider", "summary"],
  "studio.subscriptions.ring.nameWithAccount": ["provider", "account", "summary"],
  "studio.subscriptions.ring.fiveHour": ["percent"],
  "studio.subscriptions.ring.weekly": ["percent"],
  "studio.subscriptions.ring.pair": ["first", "second"],
  "studio.subscriptions.ring.stale": ["summary", "updated"],
}
