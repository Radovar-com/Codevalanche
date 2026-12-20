import type { ThemeMode } from "./theme-tokens.ts"

// ---------------------------------------------------------------------------
// Seed-independent tokens -- the DECLARED fallbacks
// ---------------------------------------------------------------------------

/**
 * Tokens this engine copies verbatim from theme-tokens.ts, grouped by the reason
 * the seeds cannot determine them. Anything NOT listed here is computed.
 *
 * This list is the honest half of the module. A derivation engine that quietly
 * left a token at its built-in value would be indistinguishable from one that
 * derived it badly, so the fallbacks are enumerated and a test asserts every one
 * of them is byte-identical to the built-in value under every preset.
 */
export const SEED_INDEPENDENT_GROUPS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  /** Geometry. A colour seed says nothing about corner radius. */
  radii: [
    "--ui-radius-xs",
    "--ui-radius-sm",
    "--ui-radius-md",
    "--ui-radius-lg",
    "--ui-radius-xl",
    "--ui-radius-2xl",
    "--ui-radius-3xl",
    "--ui-radius-4xl",
    "--ui-radius-pill",
    "--radius",
    "--workspace-panel-radius",
    "--codevalanche-start-card-radius",
    "--codevalanche-library-project-radius",
    "--codevalanche-library-card-radius",
    "--codevalanche-library-preview-radius",
    "--codevalanche-library-demo-radius",
    "--codevalanche-library-empty-radius",
  ],
  /** Spacing and layout. Same reason. */
  spacing: [
    "--ui-space-xs",
    "--ui-space-sm",
    "--ui-space-md",
    "--ui-space-lg",
    "--ui-space-xl",
    "--ui-space-2xl",
    "--ui-space-3xl",
    "--codevalanche-studio-shell-columns",
    "--scrollbar-size",
    "--scrollbar-radius",
  ],
  /** Motion. Durations and easing are an accessibility axis, not a colour one. */
  motion: ["--motion-fast", "--motion-base", "--motion-slow", "--ease-out", "--ease-spring"],
  /** Stacking order. Deriving a z-index from a colour would be nonsense. */
  layering: [
    "--z-base",
    "--z-dropdown",
    "--z-sticky",
    "--z-overlay",
    "--z-modal",
    "--z-popover",
    "--z-toast",
    "--z-tooltip",
  ],
  /**
   * The code-block palette is a SYNTAX theme, a separate artefact with its own
   * per-token meaning (keyword, string, comment). It is kept separate
   * too -- its `codeThemeId` is stored beside the chrome seeds, not derived from
   * them. Tinting it from the accent would destroy the distinctions it exists to
   * carry. `--ui-code-accent` IS derived; the rest stay.
   */
  codeBlockPalette: [
    "--ui-code-bg",
    "--ui-code-fg",
    "--ui-code-muted",
    "--ui-code-border",
    "--ui-code-surface",
    "--ui-code-surface-2",
    "--ui-code-hover-bg",
  ],
  /**
   * The device-preview chrome draws a SIMULATED phone. It must not follow the
   * app theme: a mock of a white phone stays white when Codevalanche goes dark, or
   * the preview stops being a preview.
   */
  devicePreview: [
    "--ui-device-frame",
    "--ui-device-frame-control",
    "--ui-device-screen",
    "--ui-device-foreground",
    "--ui-device-indicator",
    "--ui-device-shadow",
    "--ui-device-elevated-shadow",
  ],
  /**
   * The data-viz ramp is chosen for MUTUAL distinguishability (including under
   * colour-vision deficiency). Rotating it around a user accent is how a chart
   * ends up with two series nobody can tell apart.
   */
  dataViz: ["--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-5"],
  /**
   * Warning has no seed. `semantic` carries added/removed/skill, and inventing a
   * warning hue from the accent would collide with whatever the accent is. The
   * built-in amber is already mode-aware.
   */
  warning: ["--ui-warning", "--codevalanche-amber"],
  /** Fully transparent by definition. */
  transparent: ["--scrollbar-track"],
})

export const SEED_INDEPENDENT_TOKENS: readonly string[] = Object.freeze(
  Object.values(SEED_INDEPENDENT_GROUPS).flat(),
)

/**
 * The palette anchors of the mode a seed set is NOT describing.
 *
 * `--codevalanche-light-*` and `--codevalanche-dark-*` are two fixed ramps that both live
 * in `:root`. One seed set describes one mode, so it can honestly derive one
 * ramp; the other keeps its built-in values rather than being invented from
 * seeds that carry no information about it.
 */
export const LIGHT_RAMP_ANCHORS: readonly string[] = Object.freeze([
  "--codevalanche-light-background",
  "--codevalanche-light-surface",
  "--codevalanche-light-elevated",
  "--codevalanche-light-border",
])
export const DARK_RAMP_ANCHORS: readonly string[] = Object.freeze([
  "--codevalanche-dark-background",
  "--codevalanche-dark-surface",
  "--codevalanche-dark-card",
  "--codevalanche-dark-elevated",
  "--codevalanche-dark-border",
])

/**
 * Tokens kept as their built-in `var(...)` reference because that reference
 * already points at a token this engine derives. Their STRING is the built-in
 * one; their rendered value follows the seeds. Flattening them to a literal
 * would work but would delete the indirection the stylesheet is built on, so
 * they are reported as their own origin rather than counted as derived.
 */
export const SEED_TRANSITIVE_TOKENS: readonly string[] = Object.freeze([
  "--font-sans",
  "--codevalanche-primary",
  "--shadow-sm",
  "--shadow-md",
  "--shadow-lg",
  "--codevalanche-preview-glass-shadow",
  "--ui-bg-muted",
  "--ui-bg-surface-muted",
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--border",
  "--input",
  "--ring",
  "--sidebar",
  "--sidebar-foreground",
  "--sidebar-primary",
  "--sidebar-primary-foreground",
  "--sidebar-accent",
  "--sidebar-accent-foreground",
  "--sidebar-border",
  "--sidebar-ring",
  "--codevalanche-cyan",
  "--codevalanche-cyan-light",
  "--codevalanche-red",
  "--codevalanche-purple",
  "--codevalanche-blue",
  "--codevalanche-teal",
  "--codevalanche-teal-hover",
  "--codevalanche-green",
  "--codevalanche-danger",
  "--codevalanche-primary-600",
  "--switch-off-pressed-border",
  "--switch-off-pressed-thumb",
  "--switch-on-bg",
  "--switch-on-hover-bg",
  "--switch-focus-ring",
])

// ---------------------------------------------------------------------------
// The derivation itself
// ---------------------------------------------------------------------------

type ModeTiers = {
  /** The page's contrast against the surface, and the pole it moves toward. */
  readonly page: number
  readonly pageToward: "ink" | "black"
  /** Raised surfaces and the opaque border, against the page. */
  readonly surface2: number
  readonly surface3: number
  readonly borderSolid: number
  /** Ink-composited roles, against the page. */
  readonly hover: number
  readonly selected: number
  readonly borderSubtle: number
  readonly borderDefault: number
  readonly borderStrong: number
  readonly placeholder: number
  readonly muted: number
  readonly secondary: number
  readonly icon: number
  readonly scrollbar: number
  readonly scrollbarHover: number
  /** Accent-composited roles, against white (light) or black (dark). */
  readonly accentSoft: number
  readonly selectionRing: number
  /** The accent family: each step's contrast against the accent itself. */
  readonly accentLight: number
  readonly accentBright: number
  readonly accentGlow: number
  readonly accentHover: number
  readonly accentHoverToward: "ink" | "white"
  readonly accentPressed: number
  /** Compositing opacities: depth and glass, not legibility, so not ratios. */
  readonly shadowAlpha: number
  readonly panelShadowAlpha: number
  readonly overlayAlpha: number
  readonly glassAlpha: number
  readonly glowAlpha: number
  /** Preview and page-wash surfaces, Codevalanche's own. */
  readonly previewTintStrong: number
  readonly previewTintSoft: number
  readonly previewGlowHighlight: number
  readonly pageWashAccent: number
  readonly pageWashBlue: number
  readonly pageWashStop: number
  readonly pageBandMix: number
}

/**
 * The tiers, as WCAG contrast ratios at contrast seed 0 (every shipped pack).
 *
 * Fixed points: `borderStrong` 3.1 is the 3:1 a control's edge needs (WCAG
 * 1.4.11) with a margin for rounding; `placeholder` 4.5 is the small-text
 * minimum; the light text roles sit closer together than the dark ones because
 * a light page leaves less room above 4.5:1 before text turns black. The rest
 * are the steps Codevalanche's components were drawn with: a hover that reads
 * as a hover and a selection one clear step above it. Dark mode needs larger
 * ratios for the same perceived step, because contrast compresses near black.
 */
export const MODE_TIERS: Record<ThemeMode, ModeTiers> = Object.freeze({
  light: {
    page: 1.08,
    pageToward: "ink",
    surface2: 1.03,
    surface3: 1.06,
    borderSolid: 1.35,
    hover: 1.1,
    selected: 1.15,
    borderSubtle: 1.15,
    borderDefault: 1.25,
    borderStrong: 3.1,
    placeholder: 4.5,
    muted: 4.8,
    secondary: 6,
    icon: 4,
    scrollbar: 1.3,
    scrollbarHover: 1.8,
    accentSoft: 1.15,
    selectionRing: 1.5,
    accentLight: 1.4,
    accentBright: 1.7,
    accentGlow: 2.4,
    accentHover: 1.25,
    accentHoverToward: "ink",
    accentPressed: 1.3,
    shadowAlpha: 0.1,
    panelShadowAlpha: 0.08,
    overlayAlpha: 0.78,
    glassAlpha: 0.85,
    glowAlpha: 0.3,
    previewTintStrong: 0.07,
    previewTintSoft: 0.05,
    previewGlowHighlight: 0.9,
    pageWashAccent: 0.1,
    pageWashBlue: 0.07,
    pageWashStop: 30,
    pageBandMix: 0.68,
  },
  dark: {
    page: 1.03,
    pageToward: "black",
    surface2: 1.12,
    surface3: 1.2,
    borderSolid: 1.35,
    hover: 1.12,
    selected: 1.25,
    borderSubtle: 1.12,
    borderDefault: 1.25,
    borderStrong: 3.1,
    placeholder: 4.6,
    muted: 5.5,
    secondary: 7.5,
    icon: 4,
    scrollbar: 1.5,
    scrollbarHover: 2.4,
    accentSoft: 1.35,
    selectionRing: 1.8,
    accentLight: 1.1,
    accentBright: 1.15,
    accentGlow: 1.25,
    accentHover: 1.08,
    accentHoverToward: "white",
    accentPressed: 1.3,
    shadowAlpha: 0.4,
    panelShadowAlpha: 0.4,
    overlayAlpha: 0.78,
    glassAlpha: 0.85,
    glowAlpha: 0.3,
    previewTintStrong: 0.22,
    previewTintSoft: 0.16,
    previewGlowHighlight: 0.1,
    pageWashAccent: 0.12,
    pageWashBlue: 0.09,
    pageWashStop: 32,
    pageBandMix: 0.46,
  },
})

/**
 * The neutral ramp, as fractions of ink over the page colour. Fitted to the
 * built-in ramp so a Codevalanche-seeded theme keeps the step sizes the components
 * were designed against.
 */
export const NEUTRAL_RAMP: ReadonlyArray<readonly [string, number]> = Object.freeze([
  ["--codevalanche-neutral-950", 1],
  ["--codevalanche-neutral-900", 1],
  ["--codevalanche-neutral-800", 0.88],
  ["--codevalanche-neutral-700", 0.74],
  ["--codevalanche-neutral-600", 0.69],
  ["--codevalanche-neutral-500", 0.64],
  ["--codevalanche-neutral-400", 0.35],
  ["--codevalanche-neutral-300", 0.2],
  ["--codevalanche-neutral-200", 0.1],
  ["--codevalanche-neutral-100", 0.03],
  ["--codevalanche-neutral-50", 0],
] as const)
