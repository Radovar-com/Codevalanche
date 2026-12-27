/**
 * What a translated resource bundle is, and what it is not.
 *
 * NEVER A RUNTIME TRANSLATION. A bundle is a version-stamped file of literal
 * strings, authored by a human and shipped with the build. Codevalanche does not
 * ask a model to translate its own interface at runtime: a UI whose wording can
 * change between two launches of the same build cannot be reviewed, cannot be
 * screenshotted for support, and cannot be trusted to say the same thing twice
 * about a destructive action.
 *
 * KEYS ARE STABLE, VALUES ARE NOT. A key is an identifier the code holds
 * forever; the English text behind it may be rewritten. That is why the code
 * never keys off the English sentence, and why `codevalancheEnglishTexts.ts`, not
 * any translation, is the inventory every language is checked against.
 */

/**
 * A message with one form, or one form per CLDR plural category.
 *
 * `other` is mandatory in the plural shape because it is the only category CLDR
 * guarantees exists in every language. Everything else is optional and selected
 * only when the target language actually has it, which is what stops an English
 * author from baking a two-form assumption into Romanian (one/few/other) or
 * Arabic (zero/one/two/few/many/other).
 */
export type CodevalanchePluralMessage = {
  readonly zero?: string
  readonly one?: string
  readonly two?: string
  readonly few?: string
  readonly many?: string
  readonly other: string
}

export type CodevalancheLocaleMessage = string | CodevalanchePluralMessage

export type CodevalancheLocaleBundle = {
  /** The resource tag this bundle serves. Matches a catalog tag exactly. */
  readonly locale: string
  /**
   * Bundle version, bumped by whoever edits the strings.
   *
   * Versioned separately from the app because a translation drop is its own
   * release: support needs to be able to ask "which wording were you looking
   * at" and get an answer that is not just the app version.
   */
  readonly version: string
  /** Free-text provenance: who wrote these strings, and against which source. */
  readonly provenance: string
  readonly messages: Readonly<Record<string, CodevalancheLocaleMessage>>
}

export function isCodevalanchePluralMessage(
  value: CodevalancheLocaleMessage,
): value is CodevalanchePluralMessage {
  return typeof value === "object" && value !== null
}

/** Every literal form a message carries, used by the length/expansion checks. */
export function listCodevalancheMessageForms(value: CodevalancheLocaleMessage): readonly string[] {
  if (!isCodevalanchePluralMessage(value)) return [value]
  return [value.zero, value.one, value.two, value.few, value.many, value.other].filter(
    (form): form is string => typeof form === "string",
  )
}

const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g

/**
 * The placeholder names a message expects, as a sorted list.
 *
 * A translation that drops `{count}` or invents `{name}` is a runtime hole the
 * type system cannot see: the string renders, and the number the user needed
 * simply is not there. The bundle test compares this set across locales.
 */
export function listCodevalancheMessagePlaceholders(value: CodevalancheLocaleMessage): readonly string[] {
  const names = new Set<string>()
  for (const form of listCodevalancheMessageForms(value)) {
    for (const match of form.matchAll(PLACEHOLDER)) names.add(match[1]!)
  }
  return [...names].sort()
}
