/**
 * Codevalanche's theme DERIVATION engine -- a handful of seeds, a complete token set.
 *
 * lib/ui/theme-tokens.ts already made a theme a DATA OBJECT: 214 canonical token
 * names, a light base, a dark override map, `validateThemeTokenSet` and
 * `assertThemeTokenSetTotal`. What it could not do is AUTHOR one. Nobody hands a
 * user 214 colour pickers, so until something could turn a few choices into a
 * complete set the token layer had no product consumer at all -- only its own
 * test imported it. This module is that something.
 *
 * THE DEFECT THIS MODULE EXISTS TO PREVENT is a PARTIAL theme. Every generative
 * theme engine of this shape emits "whatever variables its code happens to
 * write", and the tokens nobody remembered render as a missing value: an
 * unstyled element, a transparent panel, black-on-black text. That is a silent
 * failure -- it survives review because the reviewer is looking at the mode and
 * the preset the author happened to have open. So the contract here is:
 *
 *   deriveCodevalancheThemeTokens() produces a value for EVERY canonical token name,
 *   in BOTH modes, for EVERY preset -- structurally, because the final loop
 *   iterates CANONICAL_THEME_TOKEN_NAMES rather than the derivation's own keys.
 *
 * Tokens the seeds genuinely cannot determine (geometry, motion, z-index, the
 * data-viz ramp, the simulated-device chrome, the code-block palette) fall back
 * to the built-in value from theme-tokens.ts. Each such group is named and
 * justified in CODEVALANCHE_SEED_INDEPENDENT_TOKENS below. The result is total either
 * way; the fallbacks are declared, not accidental.
 *
 * PLATFORM: `opaqueWindows` deliberately has NO effect on any token. A
 * translucent shell is backed by macOS window vibrancy; Windows and Linux have
 * no equivalent, so a translucent shell there leaves the transparent body
 * bleeding through, and `backdrop-filter` on fractional DPI promotes the surface
 * to a GPU layer Chromium rasterizes at the wrong scale -- text reads blurry
 * until a repaint. Codevalanche ships Windows first, so translucency is unreachable here BY
 * CONSTRUCTION: the token engine takes no platform argument, therefore it cannot
 * emit a platform-dependent value. The material decision lives in
 * `resolveCodevalancheWindowMaterial`, which is fail-closed to "opaque".
 *
 * Pure and dependency-free apart from a type/value edge to theme-tokens.ts, so
 * it is importable from `node --test`, server components and the desktop shell
 * alike. It emits CSS custom property VALUES; it never emits class names.
 *
 * HOW A TIER IS CHOSEN. Every neutral tier (hover, selected, the three borders,
 * the three text roles, the page and the raised surfaces) is defined by ONE
 * number: the WCAG contrast ratio it must reach against the page it sits on. The
 * engine then solves for the smallest ink share that reaches it. A ratio means
 * the same thing on any surface and any ink, so a user's own colours get the
 * same visual steps as the shipped packs, and the control boundary reaches 3:1
 * and the text roles reach 4.5:1 by construction rather than by a tuned alpha.
 */

import { DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT } from "./theme-state.ts"
import {
  CANONICAL_THEME_TOKEN_NAMES,
  CODEVALANCHE_THEME,
  resolveThemeTokens,
} from "./theme-tokens.ts"
import { floorSmallTextRoles } from "./theme-small-text-floor.ts"
import {
  SEED_INDEPENDENT_GROUPS,
  SEED_INDEPENDENT_TOKENS,
  LIGHT_RAMP_ANCHORS,
  DARK_RAMP_ANCHORS,
  SEED_TRANSITIVE_TOKENS,
  MODE_TIERS,
  NEUTRAL_RAMP,
} from "./theme-derivation-token-model.ts"
import type { ResolvedThemeTokens, ThemeMode, ThemeTokenSet } from "./theme-tokens.ts"

// ---------------------------------------------------------------------------
// Seed model
// ---------------------------------------------------------------------------

/**
 * Everything a user actually chooses. Six axes, not 214.
 *
 * Each field is an INDEPENDENT axis: changing `accent` must not move a
 * surface-derived token and vice versa. That independence is what makes the
 * appearance panel comprehensible, and it is pinned by a test -- a "seed set"
 * whose fields all feed one blob is just a preset list with extra steps.
 */
export type CodevalancheThemeSeeds = {
  /** Brand/interactive colour. Hex; `#abc`, `#aabbcc`, `#aabbccdd` all accepted. */
  readonly accent: string
  /** The primary panel colour. Everything in the surface ramp is mixed from it. */
  readonly surface: string
  /** The text/foreground pole. Borders, scrims and the neutral ramp mix from it. */
  readonly ink: string
  /** 0..100. Normalized per mode by `normalizeCodevalancheContrast` into [0, 1]. */
  readonly contrast: number
  /** `null` means "keep the app's own stack" -- it is not an error. */
  readonly fonts: { readonly ui: string | null; readonly code: string | null }
  /** Meaning-carrying colours that must NOT be derived from the accent. */
  readonly semantic: {
    readonly diffAdded: string
    readonly diffRemoved: string
    readonly skill: string
  }
  /** See the PLATFORM note above: affects the window material, never a token. */
  readonly opaqueWindows: boolean
}

/** Where a token's value came from. Reported by `codevalancheThemeTokenOrigins`. */
export type CodevalancheTokenOrigin = "derived" | "seed-transitive" | "fallback"

export type CodevalancheWindowMaterial = "opaque" | "translucent"

/** Exported because it appears in the signatures of the colour helpers below. */
export type RgbColor = { readonly red: number; readonly green: number; readonly blue: number }

// ---------------------------------------------------------------------------
// Colour mathematics -- total: never throws, never emits NaN
// ---------------------------------------------------------------------------

const BLACK: RgbColor = { red: 0, green: 0, blue: 0 }
const WHITE: RgbColor = { red: 255, green: 255, blue: 255 }

/**
 * The fallback for a hex string this module cannot parse.
 *
 * Throwing on a malformed colour would let one bad character in a stored
 * preference blank the entire UI, so parsing is total instead. BLACK is the pinned fallback: it is deterministic,
 * and a black accent is visibly wrong rather than invisibly plausible. Callers
 * that have a better answer -- `deriveCodevalancheThemeTokens` does -- substitute the
 * built-in seed value BEFORE parsing, so this fallback is the last line, not the
 * first.
 */
const MALFORMED_HEX_FALLBACK: RgbColor = BLACK

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

/**
 * Normalize a user-supplied colour to `#rrggbb`, or `null` if it is not a hex
 * colour at all. Short (`#abc`) and alpha (`#aabbccdd`) forms are accepted --
 * people paste both, and rejecting them is a user-facing defect, not safety.
 * Alpha is dropped: a token that must composite carries its own alpha.
 */
export function normalizeCodevalancheHex(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  const candidate = trimmed.startsWith("#") ? trimmed : `#${trimmed}`
  if (!HEX_COLOR_RE.test(candidate)) return null
  const body = candidate.slice(1).toLowerCase()
  if (body.length <= 4) {
    const r = body[0]
    const g = body[1]
    const b = body[2]
    return `#${r}${r}${g}${g}${b}${b}`
  }
  return `#${body.slice(0, 6)}`
}

/** Total hex -> RGB. Never throws, never returns NaN channels. */
export function parseCodevalancheHex(value: string): RgbColor {
  const normalized = normalizeCodevalancheHex(value)
  if (normalized === null) return MALFORMED_HEX_FALLBACK
  const packed = Number.parseInt(normalized.slice(1), 16)
  return { red: (packed >> 16) & 0xff, green: (packed >> 8) & 0xff, blue: packed & 0xff }
}

/** One channel as an integer in 0..255; anything non-finite is 0. */
function clampChannel(value: number): number {
  return Number.isFinite(value) ? Math.round(Math.min(255, Math.max(0, value))) : 0
}

/** The point `amount` of the way from `from` to `to` on one channel. */
export function mixChannel(from: number, to: number, amount: number): number {
  return clampChannel(from + (to - from) * amount)
}

/** `amount` is clamped to 0..1; a non-finite amount keeps `from`. */
export function mixRgb(from: RgbColor, to: RgbColor, amount: number): RgbColor {
  const t = Number.isFinite(amount) ? Math.min(1, Math.max(0, amount)) : 0
  return { red: mixChannel(from.red, to.red, t), green: mixChannel(from.green, to.green, t), blue: mixChannel(from.blue, to.blue, t) }
}

/** `amount` 0 returns `from`, 1 returns `to`; out-of-range values are clamped. */
export function mixCodevalancheHex(from: string, to: string, amount: number): string {
  return formatHex(mixRgb(parseCodevalancheHex(from), parseCodevalancheHex(to), amount))
}

export function formatHex(color: RgbColor): string {
  return `#${formatHexChannel(color.red)}${formatHexChannel(color.green)}${formatHexChannel(color.blue)}`
}

export function formatOpaqueRgb(color: RgbColor): string {
  return `rgb(${clampChannel(color.red)}, ${clampChannel(color.green)}, ${clampChannel(color.blue)})`
}

export function formatRgba(color: RgbColor, opacity: number): string {
  return `rgba(${clampChannel(color.red)}, ${clampChannel(color.green)}, ${clampChannel(color.blue)}, ${formatAlpha(opacity)})`
}

function formatHexChannel(value: number): string {
  return clampChannel(value).toString(16).padStart(2, "0")
}

/**
 * Alpha as the shortest exact decimal. A non-finite alpha means a broken
 * computation upstream; it resolves to 1 rather than to `NaN`, because a CSS
 * value of `rgba(0, 0, 0, NaN)` is dropped by the parser and the element renders
 * unstyled -- the exact silent failure this file is built to stop.
 */
function formatAlpha(value: number): string {
  const safe = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1
  return safe.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")
}

/**
 * A colour named by perceptual lightness (0..1), chroma and hue angle in degrees
 * (OKLCH), as sRGB. Equal lightness and chroma at different hues read as equally
 * strong, which is what a set of colours that must look like siblings needs (the
 * agent tags, the terminal's fallback hues). Out-of-gamut channels are clamped.
 */
export function codevalancheHueColor(lightness: number, chroma: number, hueDegrees: number): RgbColor {
  const angle = (hueDegrees * Math.PI) / 180
  const a = chroma * Math.cos(angle)
  const b = chroma * Math.sin(angle)
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
  const encode = (linear: number) => {
    const value = Math.min(1, Math.max(0, linear))
    return 255 * (value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055)
  }
  return {
    red: clampChannel(encode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)),
    green: clampChannel(encode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)),
    blue: clampChannel(encode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)),
  }
}

/**
 * WCAG relative luminance, used to pick a legible foreground for an arbitrary
 * user-chosen background. Codevalanche fills buttons with the ACCENT, and an
 * accent can be any colour a user likes, so the label has to be chosen rather
 * than assumed -- otherwise a pale accent ships white-on-white.
 */
export function relativeLuminance(color: RgbColor): number {
  const channel = (raw: number) => {
    const value = clampChannel(raw) / 255
    return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(color.red) + 0.7152 * channel(color.green) + 0.0722 * channel(color.blue)
}

/** Keep a white switch thumb visible without adding an outline to the thumb. */
function switchTrackOn(accent: RgbColor): string {
  if (relativeLuminance(accent) <= 0.295) return formatHex(accent)
  let low = 0, high = 1
  for (let iteration = 0; iteration < 16; iteration += 1) {
    const amount = (low + high) / 2
    if (relativeLuminance(mixRgb(accent, BLACK, amount)) > 0.295) low = amount
    else high = amount
  }
  return formatHex(mixRgb(accent, BLACK, high))
}

/** White on a dark background, a near-black tinted with that background on a light one. */
function readableOn(background: RgbColor): string {
  if (relativeLuminance(background) < 0.5) return "#ffffff"
  return formatHex(mixRgb(BLACK, background, 0.06))
}

/**
 * The label for a filled danger button: whichever of white or the tinted
 * near-black reads better (WCAG ratio). The 0.5 luminance cut above put white
 * on the dark theme's pale coral (#FF9D84, 2.0:1); the dark label is 9:1.
 */
function readableOnByContrast(background: RgbColor): string {
  const dark = mixRgb(BLACK, background, 0.06)
  const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  const surface = relativeLuminance(background)
  return ratio(surface, 1) >= ratio(surface, relativeLuminance(dark)) ? "#ffffff" : formatHex(dark)
}

// ---------------------------------------------------------------------------
// Contrast normalization
// ---------------------------------------------------------------------------

/** WCAG contrast ratio of two opaque colours, 1..21. */
export function codevalancheContrastRatio(a: RgbColor, b: RgbColor): number {
  const first = relativeLuminance(a)
  const second = relativeLuminance(b)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

/** The neutral endpoint with the higher WCAG contrast. Ties use black. */
export function codevalancheInkPole(page: RgbColor): string {
  return formatHex(codevalancheContrastRatio(BLACK, page) >= codevalancheContrastRatio(WHITE, page) ? BLACK : WHITE)
}

/**
 * The smallest share of `toward` mixed into `base` whose result reaches `ratio`
 * against `against` (the page by default). Solved by bisection to 1/1024, so it
 * is exact to the colour channel and identical in every runtime. A ratio the
 * pole cannot reach returns 1: the strongest the colours allow, never NaN.
 */
export function codevalancheShareForRatio(
  base: RgbColor,
  toward: RgbColor,
  ratio: number,
  against: RgbColor = base,
): number {
  if (!(ratio > 1)) return 0
  if (codevalancheContrastRatio(mixRgb(base, toward, 1), against) < ratio) return 1
  let low = 0
  let high = 1024
  while (high - low > 1) {
    const middle = (low + high) >> 1
    if (codevalancheContrastRatio(mixRgb(base, toward, middle / 1024), against) >= ratio) high = middle
    else low = middle
  }
  return high / 1024
}

/**
 * The contrast seed, 0..100, as a strength in [0, 1]. Linear and the same in
 * both modes: every step of the slider moves the theme by the same amount. A
 * non-finite value means "the pack's own", which every shipped pack sets to 0.
 */
export function normalizeCodevalancheContrast(value: number, _mode: ThemeMode): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value)) / 100
}

/**
 * How far the slider spreads the tiers: at 0 (every shipped pack) a tier sits on
 * its own ratio; at 100 each tier's distance from 1:1 is half again as large.
 */
function spreadRatio(ratio: number, strength: number): number {
  return 1 + (ratio - 1) * (1 + strength / 2)
}

// ---------------------------------------------------------------------------
// Window material// ---------------------------------------------------------------------------
// Window material
// ---------------------------------------------------------------------------

/**
 * Fail-closed to "opaque". `opaqueWindows: false` is a REQUEST for translucency,
 * never a grant: off macOS the answer is "opaque" no matter what the seed says,
 * because there is no vibrancy layer behind the window to be translucent
 * against. See the PLATFORM note at the top of this file.
 */
export function resolveCodevalancheWindowMaterial(
  seeds: CodevalancheThemeSeeds,
  platform: { readonly isElectron?: boolean; readonly isMac?: boolean } = {},
): CodevalancheWindowMaterial {
  return platform.isElectron === true && platform.isMac === true && seeds.opaqueWindows === false
    ? "translucent"
    : "opaque"
}

// ---------------------------------------------------------------------------
// Font stacks
// ---------------------------------------------------------------------------

/**
 * The stack the app already ships. A `null` font seed keeps it verbatim, so
 * "no choice" is not a downgrade -- it is the current behaviour.
 */
const DEFAULT_UI_FONT_STACK =
  "var(--font-codevalanche, system-ui, -apple-system, \"Segoe UI\", Roboto, Arial, sans-serif)"
// Windows stops at Consolas and macOS at ui-monospace. WebKitGTK knows neither,
// so Linux needs its own names after Consolas: "Codevalanche Linux Mono" is the
// installed "Ubuntu Sans Mono" (every Ubuntu) scaled to Consolas' exact advance
// (app/globals.css); DejaVu Sans Mono, the `monospace` default, is 9% wider and
// clipped code that fits on Windows.
const DEFAULT_CODE_FONT_STACK =
  "ui-monospace, SFMono-Regular, \"SF Mono\", Menlo, Consolas, \"Codevalanche Linux Mono\", \"Ubuntu Sans Mono\", \"Ubuntu Mono\", \"Liberation Mono\", monospace"

function quoteFontFamily(family: string): string {
  const trimmed = family.trim()
  if (trimmed.length === 0) return ""
  if (/^[A-Za-z][A-Za-z0-9-]*$/.test(trimmed)) return trimmed
  return `"${trimmed.replace(/"/g, "")}"`
}

/**
 * The UI stack goes into `--brand-font-family`. The CODE stack has no canonical
 * token to go into -- the 214-name vocabulary has no monospace family -- so it
 * is returned here rather than smuggled into the token map as a 215th name.
 * Inventing a token would break the vocabulary that `assertThemeTokenSetTotal`
 * and the globals.css conformance test both police. When a canonical monospace
 * token exists, wire it from here.
 */
export function deriveCodevalancheFontStacks(
  seeds: CodevalancheThemeSeeds,
): { readonly ui: string; readonly code: string } {
  const ui = seeds.fonts.ui === null ? null : quoteFontFamily(seeds.fonts.ui)
  const code = seeds.fonts.code === null ? null : quoteFontFamily(seeds.fonts.code)
  return {
    code: code === null || code === "" ? DEFAULT_CODE_FONT_STACK : `${code}, ${DEFAULT_CODE_FONT_STACK}`,
    ui: ui === null || ui === "" ? DEFAULT_UI_FONT_STACK : `${ui}, ${DEFAULT_UI_FONT_STACK}`,
  }
}

/**
 * Substitute the built-in seed for any field a caller got wrong, BEFORE any
 * maths runs. A stored preference is untrusted input; one bad character must
 * degrade to the built-in theme, not to a black-on-black one.
 */
function sanitizeSeeds(seeds: CodevalancheThemeSeeds, mode: ThemeMode): CodevalancheThemeSeeds {
  const builtIn = CODEVALANCHE_THEME_SEED_PRESETS.codevalanche[mode]
  const hex = (value: string, fallback: string) => normalizeCodevalancheHex(value) ?? fallback
  return {
    accent: hex(seeds.accent, builtIn.accent),
    contrast: Number.isFinite(seeds.contrast) ? seeds.contrast : builtIn.contrast,
    fonts: {
      code: typeof seeds.fonts?.code === "string" ? seeds.fonts.code : null,
      ui: typeof seeds.fonts?.ui === "string" ? seeds.fonts.ui : null,
    },
    ink: hex(seeds.ink, builtIn.ink),
    opaqueWindows: seeds.opaqueWindows !== false,
    semantic: {
      diffAdded: hex(seeds.semantic?.diffAdded ?? "", builtIn.semantic.diffAdded),
      diffRemoved: hex(seeds.semantic?.diffRemoved ?? "", builtIn.semantic.diffRemoved),
      skill: hex(seeds.semantic?.skill ?? "", builtIn.semantic.skill),
    },
    surface: hex(seeds.surface, builtIn.surface),
  }
}

/**
 * The tokens this engine COMPUTES. Everything the canonical vocabulary contains
 * beyond these keys falls back; see `deriveCodevalancheThemeTokens`.
 */
function buildSeedDerivedTokens(
  seeds: CodevalancheThemeSeeds,
  mode: ThemeMode,
): Record<string, string> {
  const k = MODE_TIERS[mode]
  const strength = normalizeCodevalancheContrast(seeds.contrast, mode)
  const isLight = mode === "light"

  const surface = parseCodevalancheHex(seeds.surface)
  const ink = parseCodevalancheHex(seeds.ink)
  const accent = parseCodevalancheHex(seeds.accent)
  const added = parseCodevalancheHex(seeds.semantic.diffAdded)
  const removed = parseCodevalancheHex(seeds.semantic.diffRemoved)
  const skill = parseCodevalancheHex(seeds.semantic.skill)

  const target = (ratio: number) => spreadRatio(ratio, strength)
  const pageAnchor = k.pageToward === "ink" ? ink : BLACK
  const page = mixRgb(surface, pageAnchor, codevalancheShareForRatio(surface, pageAnchor, target(k.page)))
  /** The ink share over the page that reaches `ratio` against the page. */
  const inkShare = (ratio: number) => codevalancheShareForRatio(page, ink, target(ratio))
  /** The surface moved toward the ink until it reaches `ratio` against the page. */
  const raised = (ratio: number) =>
    mixRgb(surface, ink, codevalancheShareForRatio(surface, ink, target(ratio), page))
  const surface2 = raised(k.surface2)
  const surface3 = raised(k.surface3)
  const borderSolid = raised(k.borderSolid)

  /** An accent step: the accent moved toward `pole` until it differs from itself by `ratio`. */
  const accentStep = (pole: RgbColor, ratio: number) =>
    mixRgb(accent, pole, codevalancheShareForRatio(accent, pole, target(ratio)))
  const accentBright = accentStep(WHITE, k.accentBright)
  const accentLight = accentStep(WHITE, k.accentLight)
  const accentGlow = accentStep(WHITE, k.accentGlow)
  const accentHover = accentStep(k.accentHoverToward === "ink" ? ink : WHITE, k.accentHover)
  const accentPressed = accentStep(BLACK, k.accentPressed)
  // Solved over the mode's own pole, not the page, so the accent axis stays independent of the surface.
  const accentGround = isLight ? WHITE : BLACK
  const accentShare = (ratio: number) => codevalancheShareForRatio(accentGround, accent, target(ratio))

  const hoverShare = inkShare(k.hover)
  const selectedShare = inkShare(k.selected)
  const mutedShare = inkShare(k.muted)
  const mutedText = mixRgb(page, ink, mutedShare)
  const textBackdrops: [RgbColor, ...RgbColor[]] = [page, surface, surface2, ...[page, surface, surface2].flatMap((backdrop) => [
    mixRgb(backdrop, ink, selectedShare),
    mixRgb(backdrop, ink, hoverShare),
  ])]
  const floored = floorSmallTextRoles(ink, textBackdrops, { muted: mutedShare, neutral500: 0.64, secondary: inkShare(k.secondary) })
  const shadow = isLight ? ink : BLACK
  const fonts = deriveCodevalancheFontStacks(seeds)

  const pageHex = formatHex(page)
  const surfaceHex = formatHex(surface)
  const surface2Hex = formatHex(surface2)
  const accentHex = formatHex(accent)
  const inkHex = formatHex(ink)
  const accentBrightHex = formatHex(accentBright)
  const accentGlowHex = formatHex(accentGlow)
  const tintStrong = (color: RgbColor) => formatHex(mixRgb(surface, color, k.previewTintStrong))
  const tintSoft = (color: RgbColor) => formatHex(mixRgb(surface, color, k.previewTintSoft))

  const derived: Record<string, string> = {
    // -- brand -----------------------------------------------------------
    // NOTE: the built-in theme carries TWO brand hues (a violet primary and a
    // cyan accent). One `accent` seed cannot reconstruct two independent hues,
    // so the engine collapses the pair into one accent FAMILY: primary, light,
    // "blue" and "glow" are progressively brighter mixes of the same seed. This
    // is the honest consequence of a single-accent seed model, and it is why a
    // seeded theme is a family resemblance to the shipped palette, not a
    // byte-identical reproduction of it.
    "--brand-primary-color": accentHex,
    "--brand-accent-color": accentBrightHex,
    "--brand-font-family": fonts.ui,
    "--codevalanche-brand-primary": accentHex,
    "--codevalanche-brand-primary-hover": formatHex(accentHover),
    "--codevalanche-brand-primary-light": formatHex(accentLight),
    "--codevalanche-brand-accent-blue": accentBrightHex,
    "--codevalanche-brand-accent-glow": accentGlowHex,

    // -- surface ramp ----------------------------------------------------
    "--ui-bg-page": pageHex,
    "--ui-bg-surface": surfaceHex,
    "--ui-bg-surface-2": surface2Hex,
    "--ui-bg-surface-hover": formatRgba(ink, hoverShare),
    "--ui-bg-selected": formatRgba(ink, selectedShare),

    // -- text ------------------------------------------------------------
    "--ui-text-primary": inkHex,
    "--ui-text-secondary": formatRgba(ink, floored.secondary),
    "--ui-text-muted": formatRgba(ink, floored.muted),
    "--ui-text-placeholder": formatRgba(ink, inkShare(k.placeholder)),

    // -- borders and focus -----------------------------------------------
    "--ui-border-subtle": formatRgba(ink, inkShare(k.borderSubtle)),
    "--ui-border-default": formatRgba(ink, inkShare(k.borderDefault)),
    "--ui-border-strong": formatRgba(ink, inkShare(k.borderStrong)),
    "--ui-ring-focus": isLight ? accentHex : accentBrightHex,

    // -- accent ----------------------------------------------------------
    "--ui-brand-accent": accentHex,
    "--ui-brand-accent-hover": formatHex(accentHover),
    "--ui-brand-accent-contrast": readableOn(accent),
    "--ui-strong-fg": readableOn(accent),
    "--ui-floating-overlay-bg": formatRgba(surface, k.overlayAlpha),
    "--ui-code-accent": accentGlowHex,

    // -- shadow ----------------------------------------------------------
    "--shadow-color": formatRgba(shadow, k.shadowAlpha * (1 + strength / 2)),
    "--workspace-panel-shadow": `0 18px 60px ${formatRgba(shadow, k.panelShadowAlpha)}`,

    // -- studio chrome ---------------------------------------------------
    "--codevalanche-studio-sidebar-bg": isLight ? formatHex(mixRgb(page, surface, 0.72)) : pageHex,
    "--codevalanche-studio-app-bg": isLight ? formatHex(mixRgb(page, surface, 0.72)) : pageHex,
    "--codevalanche-studio-panel-bg": surfaceHex,
    // K4 (Maintainer, 13 Nov 2026): the frame under the selected tab. The titlebar tone around it, the
    // sidebar as today's sidebar fill, the Coordinator the lightest zone and a task one step below it.
    "--codevalanche-studio-frame-chrome": formatHex(mixRgb(page, isLight ? ink : BLACK, isLight ? 0.07 : 0.45)),
    "--codevalanche-studio-frame-side": isLight ? formatHex(mixRgb(surface, ink, 0.05)) : pageHex,
    "--codevalanche-studio-frame-lead": isLight ? surfaceHex : formatHex(mixRgb(page, ink, 0.07)),
    "--codevalanche-studio-frame-task": isLight ? formatHex(mixRgb(surface, ink, 0.02)) : formatHex(mixRgb(page, ink, 0.035)),
    "--codevalanche-studio-frame-hairline": formatRgba(ink, isLight ? 0.1 : 0.075),
    "--codevalanche-studio-frame-accent": isLight ? accentHex : accentBrightHex,
    "--codevalanche-studio-frame-selected": formatRgba(isLight ? accent : accentBright, isLight ? 0.1 : 0.13),
    "--codevalanche-studio-titlebar-bg": pageHex,
    "--codevalanche-studio-titlebar-fg": inkHex,
    "--codevalanche-studio-titlebar-muted": formatHex(mixRgb(page, ink, floored.secondary)),
    "--codevalanche-studio-titlebar-icon": formatHex(mixRgb(page, ink, inkShare(k.icon))),
    "--codevalanche-studio-titlebar-logo-bg": inkHex,
    "--codevalanche-studio-titlebar-logo-fg": readableOn(ink),
    "--codevalanche-studio-titlebar-control-hover-bg": formatHex(mixRgb(page, ink, hoverShare)),
    "--codevalanche-studio-titlebar-control-active-bg": formatHex(mixRgb(page, ink, selectedShare)),
    "--codevalanche-studio-titlebar-control-active-fg": inkHex,
    "--codevalanche-studio-titlebar-update-bg": inkHex,
    "--codevalanche-studio-titlebar-update-fg": readableOn(ink),
    "--codevalanche-studio-titlebar-update-hover-bg": formatHex(mixRgb(ink, page, 0.12)),
    // Light needs no seam on a pale titlebar; dark does, or the pill vanishes.
    "--codevalanche-studio-titlebar-update-border": isLight ? "transparent" : formatRgba(ink, 0.14),

    // -- accent affordances ----------------------------------------------
    "--codevalanche-accent": accentHex,
    "--codevalanche-accent-strong": isLight ? accentHex : formatHex(accentLight),
    "--codevalanche-accent-hover": formatHex(accentHover),
    "--codevalanche-accent-muted": formatHex(mixRgb(accent, mutedText, 0.24)),
    "--codevalanche-accent-soft": formatRgba(accent, accentShare(k.accentSoft)),
    "--codevalanche-selection": isLight ? accentHex : formatHex(accentLight),
    "--codevalanche-selection-ring": `0 0 0 3px ${formatRgba(accent, accentShare(k.selectionRing))}`,

    // -- marketing/preview surfaces --------------------------------------
    "--codevalanche-page-bg": [
      `radial-gradient(circle at 18% 12%, ${formatRgba(accent, k.pageWashAccent)}, transparent ${k.pageWashStop}%)`,
      `radial-gradient(circle at 86% 78%, ${formatRgba(accentBright, k.pageWashBlue)}, transparent ${k.pageWashStop + 2}%)`,
      `linear-gradient(180deg, ${pageHex} 0%, ${formatHex(mixRgb(page, surface2, k.pageBandMix))} 58%, ${pageHex} 100%)`,
    ].join(", "),
    "--codevalanche-preview-tone-1": `linear-gradient(135deg, ${tintStrong(accent)} 0%, ${surfaceHex} 52%, ${surface2Hex} 100%)`,
    "--codevalanche-preview-tone-2": `linear-gradient(135deg, ${tintStrong(accentBright)} 0%, ${surfaceHex} 52%, ${surface2Hex} 100%)`,
    "--codevalanche-preview-tone-3": `linear-gradient(135deg, ${pageHex} 0%, ${surfaceHex} 52%, ${tintSoft(accent)} 100%)`,
    "--codevalanche-preview-tone-4": `linear-gradient(135deg, ${tintSoft(accentGlow)} 0%, ${surfaceHex} 52%, ${surface2Hex} 100%)`,
    "--codevalanche-preview-glow": [
      `radial-gradient(circle at 24% 18%, ${formatRgba(WHITE, k.previewGlowHighlight)}, transparent 28%)`,
      `radial-gradient(circle at 78% 72%, ${formatRgba(accentGlow, isLight ? 0.18 : 0.16)}, transparent 24%)`,
    ].join(", "),
    "--codevalanche-preview-glass-bg": formatRgba(surface, k.glassAlpha),
    "--codevalanche-preview-glass-border": formatRgba(ink, inkShare(k.borderSubtle) * 0.75),

    // -- semantic --------------------------------------------------------
    "--ui-success": formatHex(added),
    "--ui-danger": formatHex(removed),
    "--ui-info": accentHex,
    "--ui-glow": formatRgba(accentGlow, k.glowAlpha),
    "--destructive": formatHex(removed),
    "--destructive-foreground": readableOnByContrast(removed),
    "--codevalanche-red-alt": formatHex(removed),
    "--codevalanche-magenta": formatHex(skill),
    "--codevalanche-teal-dark": formatHex(accentPressed),

    // -- neutrals --------------------------------------------------------
    "--codevalanche-white": isLight ? surfaceHex : pageHex,
    "--codevalanche-black": inkHex,

    // -- switch ----------------------------------------------------------
    "--ui-switch-track-on": switchTrackOn(accent),
    "--switch-off-bg": formatHex(mixRgb(page, ink, 0.2)),
    "--switch-off-hover-bg": formatHex(mixRgb(page, ink, 0.1)),
    "--switch-off-hover-border": formatHex(mixRgb(page, ink, 0.54)),
    "--switch-off-hover-thumb": formatHex(mixRgb(page, ink, 0.54)),
    "--switch-off-pressed-bg": surfaceHex,
    "--switch-on-pressed-bg": formatHex(accentPressed),
    "--switch-disabled-off-bg": formatHex(mixRgb(page, ink, 0.1)),
    "--switch-disabled-off-thumb": formatHex(mixRgb(page, ink, 0.35)),
    "--switch-disabled-on-bg": formatHex(mixRgb(accent, surface, 0.62)),
    "--switch-thumb": surfaceHex,
    "--switch-thumb-shadow": `0 2px 3.5px ${formatRgba(shadow, 0.07)}`,

    // -- scrollbar -------------------------------------------------------
    "--scrollbar-thumb": formatRgba(ink, inkShare(k.scrollbar)),
    "--scrollbar-thumb-hover": formatRgba(ink, inkShare(k.scrollbarHover)),
  }

  for (const [token, amount] of NEUTRAL_RAMP) {
    derived[token] = formatHex(mixRgb(page, ink, token === "--codevalanche-neutral-500" ? floored.neutral500 : amount))
  }

  // The mode's own palette anchors. The opposite mode's anchors fall back --
  // one seed set describes one mode; see LIGHT_RAMP_ANCHORS / DARK_RAMP_ANCHORS.
  if (isLight) {
    derived["--codevalanche-light-background"] = pageHex
    derived["--codevalanche-light-surface"] = surfaceHex
    derived["--codevalanche-light-elevated"] = surface2Hex
    derived["--codevalanche-light-border"] = formatHex(borderSolid)
  } else {
    derived["--codevalanche-dark-background"] = pageHex
    derived["--codevalanche-dark-surface"] = surfaceHex
    derived["--codevalanche-dark-card"] = surface2Hex
    derived["--codevalanche-dark-elevated"] = formatHex(surface3)
    derived["--codevalanche-dark-border"] = formatHex(borderSolid)
  }

  return derived
}

/**
 * Seeds -> a COMPLETE token set for one mode.
 *
 * TOTALITY IS STRUCTURAL. The loop below iterates the canonical vocabulary, not
 * the derivation's own keys, so a token the derivation forgot resolves to the
 * built-in value instead of to `undefined`. A derivation key that is not
 * canonical is dropped rather than smuggled in, which keeps the output's
 * vocabulary exactly the one `assertThemeTokenSetTotal` polices.
 *
 * Deterministic: same seeds in, byte-identical map out, in canonical key order.
 */
export function deriveCodevalancheThemeTokens(
  seeds: CodevalancheThemeSeeds,
  mode: ThemeMode,
): ResolvedThemeTokens {
  const safeSeeds = sanitizeSeeds(seeds, mode)
  const derived = buildSeedDerivedTokens(safeSeeds, mode)
  const builtIn = resolveThemeTokens(CODEVALANCHE_THEME, mode)
  const resolved: Record<string, string> = {}
  for (const token of CANONICAL_THEME_TOKEN_NAMES) {
    const candidate = Object.prototype.hasOwnProperty.call(derived, token)
      ? derived[token]
      : undefined
    resolved[token] =
      typeof candidate === "string" && candidate.trim() !== "" ? candidate : builtIn[token]
  }
  return Object.freeze(resolved)
}

/**
 * Both modes at once, as a `ThemeTokenSet` -- the shape `resolveThemeTokens`,
 * `validateThemeTokenSet` and `assertThemeTokenSetTotal` already speak.
 *
 * `darkOverrides` restates every canonical token rather than only the ones that
 * differ. That is deliberate: with two independent seed sets, "same value in
 * both modes" is a coincidence of this particular pair, and a set that relied on
 * the cascade would silently inherit a light value the moment a user nudged a
 * dark seed.
 */
export function deriveCodevalancheThemeTokenSet(
  id: string,
  label: string,
  seedsByMode: Record<ThemeMode, CodevalancheThemeSeeds>,
): ThemeTokenSet {
  return Object.freeze({
    base: deriveCodevalancheThemeTokens(seedsByMode.light, "light"),
    darkOverrides: deriveCodevalancheThemeTokens(seedsByMode.dark, "dark"),
    id,
    label,
  })
}

/**
 * Where every canonical token's value came from, for this mode.
 *
 * This exists so the derivation's honesty is MEASURABLE rather than asserted: a
 * test can demand that every "fallback" really is byte-identical to the built-in
 * value and every "seed-transitive" really does reference a derived token.
 * Without it, an engine that derived nothing would look exactly like one that
 * derived everything.
 */
export function codevalancheThemeTokenOrigins(
  mode: ThemeMode,
): Readonly<Record<string, CodevalancheTokenOrigin>> {
  const derived = buildSeedDerivedTokens(CODEVALANCHE_THEME_SEED_PRESETS.codevalanche[mode], mode)
  const transitive = new Set(SEED_TRANSITIVE_TOKENS)
  const origins: Record<string, CodevalancheTokenOrigin> = {}
  for (const token of CANONICAL_THEME_TOKEN_NAMES) {
    if (Object.prototype.hasOwnProperty.call(derived, token)) {
      origins[token] = "derived"
      continue
    }
    origins[token] = transitive.has(token) ? "seed-transitive" : "fallback"
  }
  return Object.freeze(origins)
}

/** The declared fallback groups, exported so a test can name them in failures. */
export const CODEVALANCHE_SEED_INDEPENDENT_TOKENS = SEED_INDEPENDENT_TOKENS
export const CODEVALANCHE_SEED_INDEPENDENT_GROUPS = SEED_INDEPENDENT_GROUPS
export const CODEVALANCHE_SEED_TRANSITIVE_TOKENS = SEED_TRANSITIVE_TOKENS
export const CODEVALANCHE_LIGHT_RAMP_ANCHORS = LIGHT_RAMP_ANCHORS
export const CODEVALANCHE_DARK_RAMP_ANCHORS = DARK_RAMP_ANCHORS

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

/**
 * The shipped seed presets, one seed set per mode.
 *
 * Every preset sets `opaqueWindows: true`. Codevalanche ships Windows first and there
 * is no vibrancy layer there to be translucent against, so an opaque default is
 * the only one that renders correctly on the platform most users are on. The
 * flag remains a seed so a macOS user can ask for translucency and
 * `resolveCodevalancheWindowMaterial` can grant it.
 *
 * The test presets spread their contrast seeds across the slider so the axis is
 * exercised away from 0.
 */
export const CODEVALANCHE_THEME_SEED_PRESETS: Record<string, Record<ThemeMode, CodevalancheThemeSeeds>> & {
  readonly codevalanche: Record<ThemeMode, CodevalancheThemeSeeds>
} =
  Object.freeze({
    // The seed fallback for malformed preferences shares its colour source with the picker.
    codevalanche: {
      light: { ...DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT.light, opaqueWindows: true },
      dark: { ...DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT.dark, opaqueWindows: true },
    },
    /** Achromatic. Proves the engine does not assume a saturated accent. */
    graphite: Object.freeze({
      light: Object.freeze({
        accent: "#4c5566",
        contrast: 62,
        fonts: Object.freeze({ code: null, ui: null }),
        ink: "#1a1d21",
        opaqueWindows: true,
        semantic: Object.freeze({
          diffAdded: "#1e8a3e",
          diffRemoved: "#c0392b",
          skill: "#6b5bd2",
        }),
        surface: "#fafafa",
      }),
      dark: Object.freeze({
        accent: "#9aa4b5",
        contrast: 48,
        fonts: Object.freeze({ code: null, ui: null }),
        ink: "#f0f0f0",
        opaqueWindows: true,
        semantic: Object.freeze({
          diffAdded: "#46bf72",
          diffRemoved: "#ff5c5c",
          skill: "#b3a4ff",
        }),
        surface: "#1c1c1e",
      }),
    }),
    /** Warm. A high-luminance accent, which is what exercises `readableOn`. */
    ember: Object.freeze({
      light: Object.freeze({
        accent: "#d1642f",
        contrast: 45,
        fonts: Object.freeze({ code: null, ui: null }),
        ink: "#261f1a",
        opaqueWindows: true,
        semantic: Object.freeze({
          diffAdded: "#3f7d20",
          diffRemoved: "#b3261e",
          skill: "#9d5cd0",
        }),
        surface: "#fffaf6",
      }),
      dark: Object.freeze({
        accent: "#f0a35e",
        contrast: 60,
        fonts: Object.freeze({ code: null, ui: null }),
        ink: "#f7efe8",
        opaqueWindows: true,
        semantic: Object.freeze({
          diffAdded: "#7fd962",
          diffRemoved: "#ea6c73",
          skill: "#cda1fa",
        }),
        surface: "#1b1512",
      }),
    }),
    /** Cool. Also the only preset that names fonts, so that axis has coverage. */
    meridian: Object.freeze({
      light: Object.freeze({
        accent: "#0e8f89",
        contrast: 45,
        fonts: Object.freeze({ code: "JetBrains Mono", ui: "Inter" }),
        ink: "#10221f",
        opaqueWindows: true,
        semantic: Object.freeze({
          diffAdded: "#0a7d43",
          diffRemoved: "#b3261e",
          skill: "#5b5bd6",
        }),
        surface: "#f7fbfb",
      }),
      dark: Object.freeze({
        accent: "#2fd4c4",
        contrast: 72,
        fonts: Object.freeze({ code: "JetBrains Mono", ui: "Inter" }),
        ink: "#e6f2f0",
        opaqueWindows: true,
        semantic: Object.freeze({
          diffAdded: "#40c977",
          diffRemoved: "#fa423e",
          skill: "#ad7bf9",
        }),
        surface: "#0e1a1a",
      }),
    }),
  })

export const CODEVALANCHE_THEME_SEED_PRESET_IDS: readonly string[] = Object.freeze(
  Object.keys(CODEVALANCHE_THEME_SEED_PRESETS),
)
