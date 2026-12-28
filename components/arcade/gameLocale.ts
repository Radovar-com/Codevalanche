import { ArcadeError } from "../../lib/contracts/arcade/errors.ts"
import { arcadeLanguage, type ArcadeLanguage } from "../../lib/localization/arcade/language.ts"
import { gameLoaders as loaders } from "../../lib/localization/arcade/loaders.ts"

export { textDirection } from "../../lib/localization/arcade/language.ts"
export const gameLocale = arcadeLanguage

type GameCatalog = Awaited<ReturnType<typeof loaders.en>>["default"]
const catalogs = new Map<ArcadeLanguage, GameCatalog>()
const pending = new Map<ArcadeLanguage, Promise<void>>()
const failed = new Map<ArcadeLanguage, Error>()

// Keep results scoped by normalized tag. A slow previous request must not
// change the language of a newer render, or of another panel on the page.
export async function loadGameLocale(locale: string): Promise<void> {
  const language = gameLocale(locale)
  if (catalogs.has(language)) return
  const existing = pending.get(language)
  if (existing) return existing

  failed.delete(language)
  const request = loaders[language]().then(module => {
    catalogs.set(language, module.default)
  }).catch((cause: unknown) => {
    const error = cause instanceof Error ? cause : new ArcadeError("copy_missing", language)
    failed.set(language, error)
    throw error
  }).finally(() => pending.delete(language))
  pending.set(language, request)
  return request
}

function catalogFor(language: ArcadeLanguage): GameCatalog {
  const catalog = catalogs.get(language)
  if (catalog) return catalog
  const error = failed.get(language)
  if (error) throw error
  // Standalone games may mount inside React Suspense without the Studio preload.
  // Reuse a single pending promise on every render. Explicit loads can retry failures.
  throw pending.get(language) ?? loadGameLocale(language)
}

const cache = new WeakMap<object, Map<ArcadeLanguage, Record<string, string>>>()

export function gameCopy<T extends Record<string, keyof GameCatalog>>(locale: string, rows: T): { [K in keyof T]: string } {
  const language = gameLocale(locale)
  let versions = cache.get(rows)
  if (!versions) {
    versions = new Map()
    cache.set(rows, versions)
  }
  let copy = versions.get(language)
  if (!copy) {
    copy = Object.create(null) as Record<string, string>
    for (const [key, row] of Object.entries(rows)) {
      const value = catalogFor(language)[row]
      if (!value?.trim()) throw new ArcadeError("copy_incomplete", language + "/" + key)
      copy[key] = value
    }
    versions.set(language, copy)
  }
  return copy as { [K in keyof T]: string }
}
