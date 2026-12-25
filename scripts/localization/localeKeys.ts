import { CODEVALANCHE_ENGLISH_TEXTS } from "../../lib/localization/codevalancheEnglishTexts.ts"
import {
  isCodevalanchePluralMessage,
  listCodevalancheMessagePlaceholders,
  type CodevalancheLocaleMessage,
} from "../../lib/localization/codevalancheLocaleBundleContract.ts"
import notes from "../../lib/localization/texts/notes.json" with { type: "json" }

/**
 * What the tests and the text tools know about every text.
 *
 * Nothing here is written by hand: the key, its `{placeholders}` and whether it
 * is plural come from the English text, and `texts/notes.json` holds the two
 * things English cannot say, a hint for translators and a layout budget.
 *
 * `maxChars` is a LAYOUT budget, not a style preference. It is declared only for
 * strings that sit in a fixed-width control: a select option, a section title,
 * a button. German and Romanian routinely run 30-40% longer than English.
 */
export type CodevalancheLocaleKeyDefinition = {
  readonly key: string
  /** What the string is for. Read by translators; never rendered. */
  readonly description: string
  /** Placeholders the message MUST carry, exactly. */
  readonly placeholders?: readonly string[]
  /** True when the message must be authored with CLDR plural categories. */
  readonly plural?: true
  /** Layout budget in characters, for strings inside a fixed-width control. */
  readonly maxChars?: number
}

const NOTES: Readonly<Record<string, { readonly note?: string; readonly maxChars?: number } | undefined>> = notes

function define(key: string, message: CodevalancheLocaleMessage): CodevalancheLocaleKeyDefinition {
  const placeholders = listCodevalancheMessagePlaceholders(message)
  // The language list sorts on the names, so they share the option-row budget.
  const maxChars = key.startsWith("language.name.") ? 40 : NOTES[key]?.maxChars
  return {
    key,
    description: NOTES[key]?.note ?? "Codevalanche-authored interface copy.",
    ...(placeholders.length ? { placeholders } : {}),
    ...(isCodevalanchePluralMessage(message) ? { plural: true as const } : {}),
    ...(maxChars ? { maxChars } : {}),
  }
}

export const CODEVALANCHE_LOCALE_KEY_DEFINITIONS: readonly CodevalancheLocaleKeyDefinition[] = Object.entries(
  CODEVALANCHE_ENGLISH_TEXTS as Readonly<Record<string, CodevalancheLocaleMessage>>,
).map(([key, message]) => define(key, message))

export const CODEVALANCHE_LOCALE_KEYS: readonly string[] = CODEVALANCHE_LOCALE_KEY_DEFINITIONS.map(
  (definition) => definition.key,
)

const BY_KEY = new Map(CODEVALANCHE_LOCALE_KEY_DEFINITIONS.map((definition) => [definition.key, definition]))

export function getCodevalancheLocaleKeyDefinition(key: string): CodevalancheLocaleKeyDefinition | null {
  return BY_KEY.get(key) ?? null
}
