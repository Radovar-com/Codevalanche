import type { CodevalancheLocaleBundle } from "./codevalancheLocaleBundleContract.ts"
import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

// Small, self-contained Studio tools can read an already selected language
// without bringing every dynamic JSON loader into their standalone bundles.
const loaded = new Map<CodevalancheUiLocaleTag, CodevalancheLocaleBundle>()

export function readLoadedCodevalancheLocale(tag: CodevalancheUiLocaleTag): CodevalancheLocaleBundle | null {
  return loaded.get(tag) ?? null
}

export function registerLoadedCodevalancheLocale(tag: CodevalancheUiLocaleTag, bundle: CodevalancheLocaleBundle): void {
  loaded.set(tag, bundle)
}
