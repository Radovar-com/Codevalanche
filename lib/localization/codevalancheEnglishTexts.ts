import app from "./texts/en/app.json" with { type: "json" }
import projects from "./texts/en/projects.json" with { type: "json" }
import settings from "./texts/en/settings.json" with { type: "json" }
import studio from "./texts/en/studio.json" with { type: "json" }

/**
 * English, the source language and the final fallback.
 *
 * The English files ARE the inventory: a text exists because it is here, and
 * the key types below come from it. `node scripts/texts/texts.mjs` adds,
 * changes and removes texts in every language at once, and `check` fails when
 * another language disagrees with this one.
 */
export const CODEVALANCHE_ENGLISH_TEXTS = Object.freeze({ ...app, ...settings, ...projects, ...studio })

type CodevalancheTextKey = keyof typeof CODEVALANCHE_ENGLISH_TEXTS
/** The texts that are one sentence, not plural forms. */
export type CodevalanchePlainTextKey = {
  [Key in CodevalancheTextKey]: (typeof CODEVALANCHE_ENGLISH_TEXTS)[Key] extends string ? Key : never
}[CodevalancheTextKey]
export type CodevalancheStudioLocaleKey = Extract<
  CodevalancheTextKey,
  `studio.${string}` | `webRemote.${string}` | `errors.${string}`
>
export type CodevalancheSettingsLocaleKey = Extract<
  CodevalancheTextKey,
  `settings.${string}` | `power.${string}` | `common.${string}` | `archive.${string}` | `errors.${string}`
>

const STUDIO = /^(studio|webRemote|errors)\./

export function isCodevalancheStudioTextKey(key: string): key is CodevalancheStudioLocaleKey {
  return STUDIO.test(key)
}
