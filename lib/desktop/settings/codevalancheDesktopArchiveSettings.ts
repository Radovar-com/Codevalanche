/**
 * App Archive preferences: whether Codevalanche archives conversations nobody
 * has touched, and after how long.
 *
 * TWO FIELDS, STORED INDEPENDENTLY, and that independence is the whole design.
 * `archiveAfterDays` is written and read whether or not the toggle is on, the
 * same way `composer.autoContinueWaitMinutes` is. Discarding the threshold when
 * the toggle goes off would mean that turning it back on silently re-picks a
 * number the user never asked for — and the number decides how much of their
 * history leaves the sidebar, so a silent re-pick is a data decision made on
 * their behalf.
 *
 * OFF BY DEFAULT. Archiving is reversible and destroys nothing, but it still
 * removes rows from the place someone looks for their work. Nobody who has not
 * read this setting should discover it by finding an empty sidebar.
 */

/** Quick picks offered next to Custom. The first entry is also the default. */
export const CODEVALANCHE_DESKTOP_ARCHIVE_QUICK_DAYS: readonly number[] = [7, 14, 30, 90]

export const CODEVALANCHE_DESKTOP_ARCHIVE_DEFAULT_DAYS = 7

/**
 * One day is the floor because "archive everything older than zero days" is
 * "archive everything", which no threshold control should be able to express by
 * accident. Ten years is the ceiling: past that the setting is indistinguishable
 * from off, and a huge number in the box reads as a bug rather than a choice.
 */
export const CODEVALANCHE_DESKTOP_ARCHIVE_MIN_DAYS = 1
export const CODEVALANCHE_DESKTOP_ARCHIVE_MAX_DAYS = 3_650

export type CodevalancheDesktopArchiveSettings = {
  /** Opt-in. OFF by default; no sweep is ever planned until it is on. */
  readonly autoArchiveInactiveConversations: boolean
  /**
   * Days of inactivity before a conversation becomes eligible. PRESERVED while
   * the toggle is off, so re-enabling restores the user's own threshold.
   */
  readonly archiveAfterDays: number
}

export function createDefaultCodevalancheDesktopArchiveSettings(): CodevalancheDesktopArchiveSettings {
  return {
    autoArchiveInactiveConversations: false,
    archiveAfterDays: CODEVALANCHE_DESKTOP_ARCHIVE_DEFAULT_DAYS,
  }
}

/**
 * Clamp a persisted or typed threshold into the supported range.
 *
 * A non-finite, fractional or absent value falls back to the shipped default
 * rather than to the nearest bound: "7" is a decision the product made, while
 * rounding `NaN` up to 1 would silently choose the most aggressive threshold
 * that exists.
 */
export function clampCodevalancheDesktopArchiveAfterDays(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return CODEVALANCHE_DESKTOP_ARCHIVE_DEFAULT_DAYS
  }
  const whole = Math.trunc(value)
  if (whole < CODEVALANCHE_DESKTOP_ARCHIVE_MIN_DAYS) return CODEVALANCHE_DESKTOP_ARCHIVE_MIN_DAYS
  if (whole > CODEVALANCHE_DESKTOP_ARCHIVE_MAX_DAYS) return CODEVALANCHE_DESKTOP_ARCHIVE_MAX_DAYS
  return whole
}

export type CodevalancheDesktopArchiveCustomDaysValidation =
  | { readonly ok: true; readonly days: number }
  /** `reasonKey` is a locale key; the caller renders it, never this module. */
  | { readonly ok: false; readonly reasonKey: string }

/**
 * Validate what the user TYPED into Custom, before anything is persisted.
 * Accepts ungrouped ASCII digits only; locale changes do not reinterpret a
 * comma, period or alternate digit alphabet as a retention threshold.
 *
 * Deliberately NOT the same function as `clamp`. Clamping is what a persisted
 * file gets, because refusing a settings file over a stale number would cost the
 * user every other preference in it. A live text box gets a refusal instead: a
 * box that silently rewrote "0" into "1" would tell the user their threshold is
 * something they did not ask for, and they would only find out by counting the
 * conversations that disappeared.
 */
export function validateCodevalancheDesktopArchiveCustomDays(
  raw: string,
): CodevalancheDesktopArchiveCustomDaysValidation {
  const trimmed = raw.trim()
  if (trimmed === "") return { ok: false, reasonKey: "settings.archive.custom.error.empty" }
  if (!/^[0-9]+$/.test(trimmed)) return { ok: false, reasonKey: "settings.archive.custom.error.notWholeDays" }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isFinite(parsed)) return { ok: false, reasonKey: "settings.archive.custom.error.notWholeDays" }
  if (parsed < CODEVALANCHE_DESKTOP_ARCHIVE_MIN_DAYS || parsed > CODEVALANCHE_DESKTOP_ARCHIVE_MAX_DAYS) {
    return { ok: false, reasonKey: "settings.archive.custom.error.outOfRange" }
  }
  return { ok: true, days: parsed }
}

export function isCodevalancheDesktopArchiveQuickDays(value: number): boolean {
  return CODEVALANCHE_DESKTOP_ARCHIVE_QUICK_DAYS.includes(value)
}

/**
 * Accepts a missing, partial, or malformed archive block and returns a fully
 * typed value with defaults applied per field.
 *
 * `=== true` for the toggle, on purpose and for the same reason the power block
 * uses it: a legacy file carrying `"yes"`, `1` or `{}` must not be read as
 * consent to start moving somebody's conversations out of their sidebar.
 */
export function normalizeCodevalancheDesktopArchiveSettings(
  input: unknown,
): CodevalancheDesktopArchiveSettings {
  const defaults = createDefaultCodevalancheDesktopArchiveSettings()
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  return {
    autoArchiveInactiveConversations: raw.autoArchiveInactiveConversations === true,
    // Read even when the toggle is off: that is what "preserved" means here.
    archiveAfterDays: raw.archiveAfterDays === undefined
      ? defaults.archiveAfterDays
      : clampCodevalancheDesktopArchiveAfterDays(raw.archiveAfterDays),
  }
}
