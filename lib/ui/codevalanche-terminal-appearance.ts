/**
 * The Studio terminal's appearance as concrete values.
 *
 * xterm copies its palette when it is constructed, and CSS custom properties do
 * not repaint a terminal that is already open. So every appearance change is
 * resolved here into real colours and real font settings, which the surface
 * assigns to the running terminal in place.
 */

import { buildCodevalancheAppearanceThemeSeeds } from "./codevalancheAppearanceProjection.ts"
import { resolveStudioPalette } from "./studio-palette.ts"
import type { ITheme, ITerminalOptions } from "@xterm/xterm"

import {
  codevalancheHueColor,
  deriveCodevalancheFontStacks,
  formatHex,
  formatRgba,
  mixRgb,
  parseCodevalancheHex,
  type RgbColor,
} from "./theme-derivation.ts"
import {
  type CodevalancheThemeState,
  type CodevalancheThemeVariant,
} from "./theme-state.ts"

export type CodevalancheTerminalAppearance = Readonly<{
  fontFamily: string
  fontSize: number
  fontWeight: number
  fontWeightBold: number
  cursorStyle: NonNullable<ITerminalOptions["cursorStyle"]>
  cursorInactiveStyle: NonNullable<ITerminalOptions["cursorInactiveStyle"]>
  cursorWidth: number
  theme: ITheme
}>

/** The font's own regular and bold faces: nothing synthesized, nothing thinned. */
const TEXT_WEIGHT = 400
const BOLD_WEIGHT = 700

/**
 * The eight ANSI neutrals as positions between the canvas (0) and the ink (1).
 * A dark theme reads "black" as a shade near the canvas and "white" near the
 * ink. On a light canvas the meanings flip: "black" text has to stay dark and
 * "white" has to stay readable, so both sit well up the ramp toward the ink.
 */
const NEUTRAL_POSITIONS: Readonly<Record<CodevalancheThemeVariant, Readonly<Record<"black" | "brightBlack" | "white", number>>>> = {
  dark: { black: 0.2, brightBlack: 0.5, white: 0.85 },
  light: { black: 0.9, brightBlack: 0.5, white: 0.65 },
}

/** A "bright" ANSI colour is its base colour moved this far toward the ink. */
const BRIGHT_TOWARD_INK = 0.22

/** Hues for the two ANSI colours no seed names, at the strength of a terminal colour per mode. */
const FALLBACK_HUE = { yellow: 85, cyan: 210 } as const
const FALLBACK_LIGHTNESS: Readonly<Record<CodevalancheThemeVariant, number>> = { dark: 0.8, light: 0.55 }
const FALLBACK_CHROMA = 0.14

/**
 * The terminal's own canvas (owner, 14 Oct 2026: the terminal gets a different
 * background): the surface moved a little toward the ink, so it reads a shade
 * lighter than the app in a dark theme and a shade deeper in a light one, and
 * still follows every theme and seed edit. The pane paints its padding with this
 * same colour, so the shell sits in one even block.
 */
export function resolveCodevalancheTerminalCanvas(surface: RgbColor, ink: RgbColor, isDark: boolean): RgbColor {
  return mixRgb(surface, ink, isDark ? 0.075 : 0.04)
}

/**
 * Resolve a complete xterm palette and font snapshot from a normalized pack.
 * Every field is an actual colour rather than a CSS variable, so xterm can
 * repaint its canvas in place when the user switches a theme or edits a seed.
 */
export function resolveCodevalancheTerminalAppearance(
  state: CodevalancheThemeState,
  variant: CodevalancheThemeVariant,
): CodevalancheTerminalAppearance {
  const seeds = buildCodevalancheAppearanceThemeSeeds(state, variant)
  const isDark = variant === "dark"
  const surface = parseCodevalancheHex(seeds.surface)
  const ink = parseCodevalancheHex(seeds.ink)
  const canvas = resolveCodevalancheTerminalCanvas(surface, ink, isDark)
  const palette = resolveStudioPalette(state.codeThemeIds[variant], variant, seeds)
  const fallback = (hue: number) => codevalancheHueColor(FALLBACK_LIGHTNESS[variant], FALLBACK_CHROMA, hue)

  const red = parseCodevalancheHex(seeds.semantic.diffRemoved)
  const green = parseCodevalancheHex(seeds.semantic.diffAdded)
  const yellow = palette ? parseCodevalancheHex(palette.warn) : fallback(FALLBACK_HUE.yellow)
  const blue = parseCodevalancheHex(seeds.accent)
  const magenta = parseCodevalancheHex(seeds.semantic.skill)
  const cyan = palette ? parseCodevalancheHex(palette.info) : fallback(FALLBACK_HUE.cyan)

  const neutral = (position: number) => formatHex(mixRgb(canvas, ink, position))
  const bright = (color: RgbColor) => formatHex(mixRgb(color, ink, BRIGHT_TOWARD_INK))
  const positions = NEUTRAL_POSITIONS[variant]
  const foreground = formatHex(ink)

  return Object.freeze({
    fontFamily: deriveCodevalancheFontStacks(seeds).code,
    fontSize: state.terminalFontSizePx,
    fontWeight: TEXT_WEIGHT,
    fontWeightBold: BOLD_WEIGHT,
    cursorStyle: "bar",
    cursorInactiveStyle: "bar",
    cursorWidth: 1,
    theme: Object.freeze({
      background: formatHex(canvas),
      foreground,
      cursor: foreground,
      selectionBackground: formatRgba(blue, 0.28),
      black: neutral(positions.black),
      red: formatHex(red),
      green: formatHex(green),
      yellow: formatHex(yellow),
      blue: formatHex(blue),
      magenta: formatHex(magenta),
      cyan: formatHex(cyan),
      white: neutral(positions.white),
      brightBlack: palette?.muted ?? neutral(positions.brightBlack),
      brightRed: bright(red),
      brightGreen: bright(green),
      brightYellow: bright(yellow),
      brightBlue: bright(blue),
      brightMagenta: bright(magenta),
      brightCyan: bright(cyan),
      brightWhite: foreground,
      scrollbarSliderBackground: formatRgba(ink, 0.2),
      scrollbarSliderHoverBackground: formatRgba(ink, 0.3),
      scrollbarSliderActiveBackground: formatRgba(ink, 0.4),
    }),
  })
}
