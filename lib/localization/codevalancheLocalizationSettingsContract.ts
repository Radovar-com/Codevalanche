import {
  CODEVALANCHE_UI_LOCALE_SYSTEM,
  type CodevalancheUiLocaleSelection,
} from "./codevalancheLocaleCatalog.ts"
import { normalizeCodevalancheUiLocaleSelection } from "./codevalancheLocaleResolution.ts"
import {
  CODEVALANCHE_DEFAULT_TIME_FORMAT,
  normalizeCodevalancheTimeFormat,
  type CodevalancheTimeFormat,
} from "./codevalancheTimeFormat.ts"

/**
 * The persisted half of the Language and time section.
 *
 * TWO INDEPENDENT AXES, ON PURPOSE. The interface language and the clock are
 * stored as separate fields because they answer separate questions: a Romanian
 * speaker may want a 24-hour clock, and an English speaker in Europe may want
 * one too. Deriving the clock from the language would take that choice away
 * from both of them, and deriving the language from the clock is meaningless.
 *
 * NEITHER FIELD IS A TIME ZONE. There is deliberately no zone here. The zone is
 * the operating system's, it is read live, and nothing in Settings may override
 * it — see `codevalancheTimeFormat.ts`.
 *
 * BOTH DEFAULT TO "system". A first launch follows the machine, which is the
 * only default that is not a guess about the person using it.
 */
export type CodevalancheDesktopLocalizationSettings = {
  /** `"system"`, or an offered BCP 47 tag the user picked explicitly. */
  readonly uiLocale: CodevalancheUiLocaleSelection
  readonly timeFormat: CodevalancheTimeFormat
}

export function createDefaultCodevalancheDesktopLocalizationSettings(): CodevalancheDesktopLocalizationSettings {
  return {
    uiLocale: CODEVALANCHE_UI_LOCALE_SYSTEM,
    timeFormat: CODEVALANCHE_DEFAULT_TIME_FORMAT,
  }
}

/**
 * Accepts a missing, partial, or malformed block and returns a fully typed one.
 *
 * An unreadable value falls back to `system` per field rather than refusing the
 * whole settings file. The same reasoning as `composer`: the safe answer is
 * also the default, so a bad value costs the user one re-pick — while refusing
 * the file would cost them every provider they had configured. A retired locale
 * tag from an older build lands here too, and follows the machine again.
 */
export function normalizeCodevalancheDesktopLocalizationSettings(
  input: unknown,
): CodevalancheDesktopLocalizationSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return createDefaultCodevalancheDesktopLocalizationSettings()
  }
  const raw = input as Record<string, unknown>
  return {
    uiLocale: normalizeCodevalancheUiLocaleSelection(raw.uiLocale),
    timeFormat: normalizeCodevalancheTimeFormat(raw.timeFormat),
  }
}
