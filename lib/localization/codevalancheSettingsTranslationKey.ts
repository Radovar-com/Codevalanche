import type { CodevalancheSettingsTranslationKey } from "./codevalancheSettingsLocaleKeys.ts"

// Kept apart from the key definitions: those carry every settings sentence in
// English, and a component that only names a key must not load them with it.
export function asCodevalancheSettingsTranslationKey(key: string): CodevalancheSettingsTranslationKey {
  // This is the explicit escape hatch for keys assembled from a closed runtime
  // registry. Unknown values intentionally flow to the core translator, whose
  // missing-key contract renders the exact key visibly instead of crashing.
  // Literal call sites still use the strict union on settingsT directly.
  return key as CodevalancheSettingsTranslationKey
}
