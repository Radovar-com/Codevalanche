import {
  codevalancheContrastRatio,
  codevalancheInkPole,
  codevalancheShareForRatio,
  mixCodevalancheHex,
  parseCodevalancheHex,
  type CodevalancheThemeSeeds,
} from "./theme-derivation.ts"
import type { CodevalancheThemeState, CodevalancheThemeVariant } from "./theme-state.ts"

/** Non-canonical code-font property shared by live and first-paint projection. */
export const CODEVALANCHE_APPEARANCE_CODE_FONT_TOKEN = "--codevalanche-code-font-family"

/** Below this WCAG ratio text cannot be told from the page, so nobody could find the way back. */
const READABLE_INK_RATIO = 3

/**
 * The ink that is painted. The app repaints on every colour the user types, so
 * one text colour equal to the surface hid every control, Settings included, and
 * a restart kept it hidden. Such an ink is moved toward black or white until it
 * can be read. The saved colour stays the user's, and any readable one is
 * painted exactly as chosen.
 */
function readableInk(ink: string, surface: string): string {
  const color = parseCodevalancheHex(ink)
  const page = parseCodevalancheHex(surface)
  if (codevalancheContrastRatio(color, page) >= READABLE_INK_RATIO) return ink
  const pole = codevalancheInkPole(page)
  return mixCodevalancheHex(ink, pole, codevalancheShareForRatio(color, parseCodevalancheHex(pole), READABLE_INK_RATIO, page))
}

/**
 * Project the saved seeds to the ones that are painted, without changing them:
 * a readable ink, and the global system-font override. Turning the override off
 * restores the custom font and the original seeds.
 */
export function buildCodevalancheAppearanceThemeSeeds(
  state: CodevalancheThemeState,
  variant: CodevalancheThemeVariant,
): CodevalancheThemeSeeds {
  const saved = state.seeds[variant]
  const ink = readableInk(saved.ink, saved.surface)
  const seeds = ink === saved.ink ? saved : Object.freeze({ ...saved, ink })
  if (!state.systemUiFont) return seeds
  return Object.freeze({ ...seeds, fonts: Object.freeze({ ui: "system-ui", code: seeds.fonts.code }) })
}
