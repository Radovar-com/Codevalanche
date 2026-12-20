// PC resources (opus/resurse-avertisment-b-18d)
/**
 * This PC's load (18 Dec 2026): the sidebar notice that the PC is working too
 * hard, and the Machine load card in the Activity panel.
 *
 * Kept beside `codevalancheStudioLocaleKeys.ts` like the iPhone and Android
 * words: spread into that list as one block. Placeholders: `{name}` (a task's
 * title), `{cpu}` (a percentage, already formatted), `{memory}`, `{free}` and
 * `{total}` (sizes, already formatted).
 */
export const CODEVALANCHE_STUDIO_HOST_LOAD_LOCALE_KEYS = [
  "studio.hostLoad.signal.memory.elevated",
  "studio.hostLoad.signal.memory.severe",
  "studio.hostLoad.signal.cpu.elevated",
  "studio.hostLoad.signal.cpu.severe",
  "studio.hostLoad.signal.disk.elevated",
  "studio.hostLoad.signal.disk.severe",
  "studio.hostLoad.signal.io.elevated",
  "studio.hostLoad.signal.io.severe",
  "studio.hostLoad.notice.fallback",
  "studio.hostLoad.notice.heaviest",
  "studio.hostLoad.notice.runUsage",
  "studio.hostLoad.notice.forceStop",
  "studio.hostLoad.notice.forceStopNamed",
  "studio.hostLoad.notice.stopping",
  "studio.hostLoad.notice.stopFailed",
  "studio.hostLoad.notice.hide",
  "studio.hostLoad.notice.hideUntilClear",
  "studio.hostLoad.notice.hideHour",
  "studio.hostLoad.notice.hideTomorrow",
  "studio.hostLoad.card.cpu",
  "studio.hostLoad.card.memory",
  "studio.hostLoad.card.freeOfTotal",
  "studio.hostLoad.card.driveBadge",
  "studio.hostLoad.card.driveBadgeHint",
  "studio.hostLoad.card.loading",
  "studio.hostLoad.card.level.elevated",
  "studio.hostLoad.card.level.severe",
  "studio.hostLoad.card.drive.elevated",
  "studio.hostLoad.card.drive.severe",
] as const

export type CodevalancheStudioHostLoadLocaleKey = typeof CODEVALANCHE_STUDIO_HOST_LOAD_LOCALE_KEYS[number]

/** The keys that carry placeholders (see the list above); every other host-load key carries none. */
export const CODEVALANCHE_STUDIO_HOST_LOAD_PLACEHOLDERS: Readonly<Partial<Record<CodevalancheStudioHostLoadLocaleKey, readonly string[]>>> = {
  "studio.hostLoad.notice.runUsage": ["cpu", "memory"],
  "studio.hostLoad.notice.forceStopNamed": ["name"],
  "studio.hostLoad.card.freeOfTotal": ["free", "total"],
}
