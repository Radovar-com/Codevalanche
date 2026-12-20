import type { CodevalancheThemeSeeds } from "./theme-derivation.ts"
import type { CodevalancheThemeState, CodevalancheThemeVariant } from "./theme-state.ts"

/** Non-canonical code-font property shared by live and first-paint projection. */
export const CODEVALANCHE_APPEARANCE_CODE_FONT_TOKEN = "--codevalanche-code-font-family"

/**
 * Project a global preference without changing its saved font. Turning the
 * system-font override off restores the custom font and the original seeds.
 */
export function buildCodevalancheAppearanceThemeSeeds(
  state: CodevalancheThemeState,
  variant: CodevalancheThemeVariant,
): CodevalancheThemeSeeds {
  const seeds = state.seeds[variant]
  if (!state.systemUiFont) return seeds
  return Object.freeze({ ...seeds, fonts: Object.freeze({ ui: "system-ui", code: seeds.fonts.code }) })
}
