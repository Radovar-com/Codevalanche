import {
  deriveCodevalancheThemeTokens,
  parseCodevalancheHex,
  relativeLuminance,
  type CodevalancheThemeSeeds,
  type RgbColor,
} from "../../lib/ui/theme-derivation.ts"
import type { ThemeMode } from "../../lib/ui/theme-tokens.ts"

/**
 * The contrast ratios a pack actually paints, measured on the derived tokens.
 *
 * WHY NOT THE SEEDS. The readability guard in the settings model compares ink
 * to surface, which is the body-text ratio and nothing else. The contrast
 * SLIDER, though, moves the alpha of secondary text and borders -- values the
 * derivation computes, not the user. A number beside that slider is only honest
 * if it is read from what the derivation produced, so this module runs the real
 * derivation and composites the real rgba over the real surface. Two
 * derivations that agree until the day they do not is the disease this file
 * refuses to catch.
 *
 * WCAG 2.x ratios, rounded to two decimals. `null` means a token could not be
 * parsed, which is a real answer: inventing a ratio would make the AA badge
 * confidently wrong in whichever direction the guess fell.
 */

export type CodevalancheAppearanceContrastMeasurement = {
  /** `--ui-text-primary` over `--ui-bg-surface`. */
  readonly primary: number | null
  /** `--ui-text-secondary` (an alpha of ink) composited over `--ui-bg-surface`. */
  readonly secondary: number | null
  /** `--ui-border-default` composited over the surface. Borders are decorative; shown, not judged. */
  readonly border: number | null
  /**
   * The token strings the ratios were measured on, so a live sample can be
   * painted with EXACTLY what was measured rather than a second guess at it.
   */
  readonly paint: {
    readonly surface: string
    readonly primary: string
    readonly secondary: string
    readonly border: string
  }
}

export const CODEVALANCHE_AA_BODY_TEXT_RATIO = 4.5

type Rgba = RgbColor & { readonly alpha: number }

const RGB_PATTERN = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i

/** Hex or the `rgb()` / `rgba()` forms the derivation writes. Anything else is null. */
export function parseCodevalancheCssColor(value: string | undefined): Rgba | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return { ...parseCodevalancheHex(trimmed), alpha: 1 }
  const match = RGB_PATTERN.exec(trimmed)
  if (!match) return null
  const [, red, green, blue, alpha] = match
  const parsed = {
    red: Number(red),
    green: Number(green),
    blue: Number(blue),
    alpha: alpha === undefined ? 1 : Number(alpha),
  }
  if (![parsed.red, parsed.green, parsed.blue, parsed.alpha].every(Number.isFinite)) return null
  return { ...parsed, alpha: Math.min(1, Math.max(0, parsed.alpha)) }
}

/** Source-over compositing of a translucent colour on an opaque backdrop. */
export function compositeCodevalancheColor(foreground: Rgba, backdrop: RgbColor): RgbColor {
  const mix = (top: number, bottom: number) => top * foreground.alpha + bottom * (1 - foreground.alpha)
  return {
    red: mix(foreground.red, backdrop.red),
    green: mix(foreground.green, backdrop.green),
    blue: mix(foreground.blue, backdrop.blue),
  }
}

export function codevalancheContrastRatio(foreground: RgbColor, backdrop: RgbColor): number {
  const a = relativeLuminance(foreground)
  const b = relativeLuminance(backdrop)
  const lighter = Math.max(a, b)
  const darker = Math.min(a, b)
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100
}

export function measureCodevalancheAppearanceContrast(
  seeds: CodevalancheThemeSeeds,
  mode: ThemeMode,
): CodevalancheAppearanceContrastMeasurement {
  const tokens = deriveCodevalancheThemeTokens(seeds, mode) as Record<string, string | undefined>
  const paint = {
    surface: tokens["--ui-bg-surface"] ?? "",
    primary: tokens["--ui-text-primary"] ?? "",
    secondary: tokens["--ui-text-secondary"] ?? "",
    border: tokens["--ui-border-default"] ?? "",
  }
  const surface = parseCodevalancheCssColor(paint.surface)
  if (!surface) return { primary: null, secondary: null, border: null, paint }
  const ratioOf = (value: string): number | null => {
    const color = parseCodevalancheCssColor(value)
    if (!color) return null
    return codevalancheContrastRatio(compositeCodevalancheColor(color, surface), surface)
  }
  return {
    primary: ratioOf(paint.primary),
    secondary: ratioOf(paint.secondary),
    border: ratioOf(paint.border),
    paint,
  }
}
