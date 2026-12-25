import { readCatalog, readTexts } from "../../scripts/texts/store.mjs"
import type { CODEVALANCHE_ENGLISH_TEXTS } from "../../lib/localization/codevalancheEnglishTexts.ts"

/**
 * The interface texts, for tests: read from lib/localization/texts, whole
 * languages at a time. A test that walks every language takes the list from
 * here, so a language added tomorrow is tested without editing the test.
 */
type Texts = typeof CODEVALANCHE_ENGLISH_TEXTS

const FAMILIES = {
  Studio: /^(studio|webRemote|errors)\./,
  Coordinator: /^studio\./,
  ProjectSettingsWindow: /^studio\.projectSettings\./,
  WebRemote: /^webRemote\./,
  Settings: /^(settings|power|common|archive|errors)\./,
  "": /^/,
} as const
type Family = keyof typeof FAMILIES

/** File-style names tests loop over: `ptBR` for `pt-BR`. */
export const LANGUAGE_NAMES: readonly string[] = readCatalog().languages
  .filter(({ draft }: { draft?: boolean }) => !draft)
  .map(({ tag }: { tag: string }) => tag.replace("-", ""))

const tagOf = (name: string): string => {
  const tag = readCatalog().languages.map((language: { tag: string }) => language.tag)
    .find((candidate: string) => candidate === name || candidate.replace("-", "") === name)
  if (!tag) throw new Error(`no such language: ${name}`)
  return tag
}

const split = (file: string): { name: string; family: Family } => {
  const bare = file.replace(/^.*\//, "").replace(/\.ts$/, "")
  const family = (Object.keys(FAMILIES) as Family[]).find((suffix) => suffix && bare.endsWith(suffix)) ?? ""
  return { name: family ? bare.slice(0, -family.length) : bare, family }
}

/** The texts of `roStudio`, `arSettings` or a whole language (`ro`). */
export function localizedTexts(file: string): Texts {
  const { name, family } = split(file)
  return Object.fromEntries(Object.entries(readTexts(tagOf(name))).filter(([key]) => FAMILIES[family].test(key))) as Texts
}

/** The same texts one per line, for tests that search the wording itself. */
export function localizedSource(file: string): string {
  return Object.entries(localizedTexts(file)).map(([key, text]) => `  ${JSON.stringify(key)}: ${JSON.stringify(text)},`).join("\n")
}

/** `arStudio`, `deStudio`... one name per language. */
export const localizedFiles = (family: Family): readonly string[] => LANGUAGE_NAMES.map((name) => `${name}${family}`)

const bundle = (locale: string) => ({ locale, messages: localizedTexts(locale) })

export const CODEVALANCHE_STUDIO_MESSAGES_EN = localizedTexts("enStudio")
export const CODEVALANCHE_STUDIO_MESSAGES_RO = localizedTexts("roStudio")
export const CODEVALANCHE_STUDIO_MESSAGES_AR = localizedTexts("arStudio")
export const CODEVALANCHE_SETTINGS_MESSAGES_EN = localizedTexts("enSettings")
export const CODEVALANCHE_SETTINGS_MESSAGES_RO = localizedTexts("roSettings")
export const CODEVALANCHE_SETTINGS_MESSAGES_AR = localizedTexts("arSettings")
export const CODEVALANCHE_COORDINATOR_MESSAGES_EN = localizedTexts("enCoordinator")
export const CODEVALANCHE_COORDINATOR_MESSAGES_RO = localizedTexts("roCoordinator")
export const CODEVALANCHE_COORDINATOR_MESSAGES_AR = localizedTexts("arCoordinator")
export const CODEVALANCHE_WEB_REMOTE_MESSAGES_EN = localizedTexts("enWebRemote")
export const CODEVALANCHE_LOCALE_BUNDLE_EN = bundle("en")
export const CODEVALANCHE_LOCALE_BUNDLE_RO = bundle("ro")
export const CODEVALANCHE_LOCALE_BUNDLE_AR = bundle("ar")

/** Every language's texts under these prefixes, by language tag. */
export function textsByLanguage(...prefixes: string[]): Record<string, Texts> {
  return Object.fromEntries(readCatalog().languages
    .filter(({ draft }: { draft?: boolean }) => !draft)
    .map(({ tag }: { tag: string }) => [tag, Object.fromEntries(Object.entries(readTexts(tag))
      .filter(([key]) => prefixes.some((prefix) => key.startsWith(prefix)))) as Texts]))
}

/** The keys under these prefixes, from the English files. */
export const textKeys = (...prefixes: string[]) => Object.keys(readTexts("en"))
  .filter((key) => prefixes.some((prefix) => key.startsWith(prefix))) as (keyof Texts)[]
