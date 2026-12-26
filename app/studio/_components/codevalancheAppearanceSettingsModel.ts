import { normalizeCodevalancheHex, type CodevalancheThemeSeeds } from "../../../lib/ui/theme-derivation.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import {
  CODEVALANCHE_CODE_THEME_OPTIONS,
  CODEVALANCHE_UI_DENSITIES,
  areCodevalancheThemeSeedsEqual,
  getCodevalancheCodeThemeSeeds,
  isCodevalancheThemeVariantModified,
  listCodevalancheCodeThemes,
  normalizeCodevalancheCodeThemeId,
  resolveCodevalancheThemeVariant,
  setCodevalancheThemeCodeThemeId,
  type CodevalancheThemeState,
  type CodevalancheThemeVariant,
} from "../../../lib/ui/theme-state.ts"

/**
 * The Appearance settings model.
 *
 * Every decision that is not JSX lives here: which control rows exist, what
 * they are called, which themes the catalog offers, what the contrast bounds
 * are, which rows go dead in which state, and how the panel summarises a
 * selection. The panel renders this; it decides nothing.
 *
 * THE DEFECT THIS PREVENTS. A settings panel that keeps its own copy of the
 * rules is a panel whose rules can only be checked by rendering it. Rendering
 * needs a DOM, a DOM needs a browser harness, and the harness never gets
 * written -- so the rules ship unchecked. Here the rules are data, and
 * `node --test` can enumerate them.
 *
 * NO COLOUR IS AUTHORED HERE. Not one hex literal, and a fossil asserts it.
 * Every colour this screen can show -- catalog previews, the shortlist swatches
 * beside the accent / surface / text controls, the values in the summary --
 * is read out of the theme catalog in `lib/ui/theme-state.ts`. An earlier draft
 * of this file DID author its own preset palette, and it was wrong within the
 * hour: the owner ruled Codevalanche's hand-picked colours placeholders and adopted
 * the donor catalog's, and every colour invented here would have had to be
 * re-picked by hand to follow. Sourcing them from the catalog means there is
 * exactly one place colour lives, and this is not it.
 *
 * WHAT THIS MODULE DOES NOT DO. It does not hold state, normalize seeds, derive
 * tokens, or parse share strings. `lib/ui/theme-state.ts` owns the state and the
 * catalog; `lib/ui/theme-derivation.ts` owns seeds-to-tokens. A second copy of
 * either here would be the exact disease this wave exists to cure: two
 * derivations that agree until the day they do not.
 */

/** Re-exported so the panel has ONE import for its vocabulary. */
export type CodevalancheAppearanceVariant = CodevalancheThemeVariant

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/**
 * Contrast is a bounded integer. The bounds are declared once, here, so the
 * slider, the clamp, and the test all read the SAME numbers -- a slider whose
 * `max` disagrees with the clamp is a control that looks broken at one end.
 */
export const CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS = Object.freeze({
  min: 0,
  max: 100,
  step: 1,
  fallback: 50,
})

/**
 * Bound a contrast value before it leaves the control.
 *
 * The defect this prevents is an out-of-range number reaching the derivation,
 * where a contrast far outside the band drives mix ratios past their ends and
 * flattens every border in the product. Non-finite input lands on the fallback
 * rather than propagating, because a range input bound to NaN goes
 * uncontrolled in React and stops responding to the user at all.
 */
export function clampCodevalancheAppearanceContrast(
  value: unknown,
  fallback: number = CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS.fallback,
): number {
  const numeric = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(numeric)) return fallback
  const rounded = Math.round(numeric)
  if (rounded < CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS.min) return CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS.min
  if (rounded > CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS.max) return CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS.max
  return rounded
}

/**
 * The custom property the code font stack is written to.
 *
 * The 214-name canonical vocabulary has NO monospace family token, which
 * `deriveCodevalancheFontStacks` documents and deliberately refuses to paper over by
 * inventing a 215th canonical name -- that would break the totality gate and
 * the globals.css conformance test. So the code stack is applied under this
 * declared, non-canonical name. When a canonical monospace token lands, this
 * constant is the one place to retarget.
 */
export { CODEVALANCHE_APPEARANCE_CODE_FONT_TOKEN } from "../../../lib/ui/codevalancheAppearanceProjection.ts"

// ---------------------------------------------------------------------------
// The theme catalog -- the primary control
// ---------------------------------------------------------------------------

/**
 * The three seeds a preview shows. Enough to judge a theme by eye and no more:
 * a preview that rendered all ten seeds would be a screenshot, not a swatch.
 */
export type CodevalancheAppearanceThemeSwatch = {
  readonly accent: string
  readonly surface: string
  readonly ink: string
}

export type CodevalancheAppearanceThemeCatalogEntry = {
  readonly id: string
  readonly label: string
  readonly selected: boolean
  readonly swatch: CodevalancheAppearanceThemeSwatch
}

/**
 * The themes offerable in this variant, in catalog order, each with its own
 * colours for the preview.
 *
 * Availability is NEVER a list maintained here. Roughly half the catalog is
 * dark-only and one theme is light-only, and a second copy of that fact would
 * be wrong the first time a theme gains a variant -- offering a theme in a
 * variant it has no seeds for silently hands the user the DEFAULT palette under
 * another theme's name, which looks like the picker is broken.
 */
export function listCodevalancheAppearanceThemeCatalog(
  state: CodevalancheThemeState,
  variant: CodevalancheAppearanceVariant,
): readonly CodevalancheAppearanceThemeCatalogEntry[] {
  const selectedId = normalizeCodevalancheCodeThemeId(state.codeThemeIds[variant], variant)
  return Object.freeze(
    listCodevalancheCodeThemes(variant).map((option) => {
      const seeds = getCodevalancheCodeThemeSeeds(option.id, variant)
      return Object.freeze({
        id: option.id,
        label: option.label,
        selected: option.id === selectedId,
        swatch: Object.freeze({ accent: seeds.accent, surface: seeds.surface, ink: seeds.ink }),
      })
    }),
  )
}

export type CodevalancheAppearanceThemeSelection = {
  readonly id: string
  readonly label: string
  readonly customised: boolean
  /** What to SHOW. Carries the modified marker so no caller has to re-derive it. */
  readonly display: string
}

/**
 * Has the user edited away from the theme they picked?
 *
 * Defined as "selecting this theme again would change something", and computed
 * by actually running Lane 2's selection and comparing. Defining it any other
 * way -- comparing against the theme's full seed row, say -- would be WRONG,
 * because selection applies a patch: a theme that does not assert contrast
 * leaves the user's contrast alone, so a user who never touched a colour would
 * be labelled "modified" for a contrast the theme never claimed. Running the
 * real selection means this marker cannot drift from what the button does.
 */
export function isCodevalancheAppearanceThemeCustomised(
  state: CodevalancheThemeState,
  variant: CodevalancheAppearanceVariant,
): boolean {
  const id = normalizeCodevalancheCodeThemeId(state.codeThemeIds[variant], variant)
  const reapplied = setCodevalancheThemeCodeThemeId(state, variant, id)
  return !areCodevalancheThemeSeedsEqual(state.seeds[variant], reapplied.seeds[variant])
}

/**
 * The theme name to show, and whether it is still honest.
 *
 * Continuing to display "Tokyo Night" after the user has recoloured half of it
 * is the defect: the label becomes a claim the pixels do not support, and the
 * user's next question -- "why doesn't my Tokyo Night look like the screenshot"
 * -- has no answer anywhere on the screen.
 */
export function describeCodevalancheAppearanceThemeSelection(
  state: CodevalancheThemeState,
  variant: CodevalancheAppearanceVariant,
): CodevalancheAppearanceThemeSelection {
  const id = normalizeCodevalancheCodeThemeId(state.codeThemeIds[variant], variant)
  const label = CODEVALANCHE_CODE_THEME_OPTIONS.find((option) => option.id === id)?.label ?? id
  const customised = isCodevalancheAppearanceThemeCustomised(state, variant)
  return Object.freeze({
    id,
    label,
    customised,
    display: customised ? `${label} (modified)` : label,
  })
}

// ---------------------------------------------------------------------------
// Per-axis shortlists, read out of the catalog
// ---------------------------------------------------------------------------

export type CodevalancheAppearanceColorPreset = {
  readonly id: string
  /** The theme this colour comes from, so a swatch can say where it is from. */
  readonly label: string
  readonly value: string
}

/**
 * How many swatches sit beside a colour control.
 *
 * The catalog picker above is the COMPLETE list; this row is a shortcut. A
 * swatch strip longer than this wraps into a wall that is slower to scan than
 * the picker it duplicates, so the strip stays short on purpose.
 */
const CODEVALANCHE_APPEARANCE_PRESET_SWATCH_LIMIT = 8

export type CodevalancheAppearanceColorRowId = "accent" | "surface" | "ink"

const PRESET_CACHE = new Map<string, readonly CodevalancheAppearanceColorPreset[]>()

/**
 * The first distinct values this axis takes across the catalog, in catalog
 * order, each labelled with the theme that supplies it.
 *
 * Deliberately a function of the VARIANT ONLY, never of the current value: a
 * strip that reshuffled to include whatever the user just typed would move the
 * swatch under their cursor mid-click.
 */
export function listCodevalancheAppearanceColorPresets(
  rowId: CodevalancheAppearanceColorRowId,
  variant: CodevalancheAppearanceVariant,
): readonly CodevalancheAppearanceColorPreset[] {
  const key = `${rowId}:${variant}`
  const cached = PRESET_CACHE.get(key)
  if (cached) return cached

  const byValue = new Map<string, string>()
  for (const option of listCodevalancheCodeThemes(variant)) {
    const value = getCodevalancheCodeThemeSeeds(option.id, variant)[rowId]
    if (!byValue.has(value)) byValue.set(value, option.label)
    if (byValue.size >= CODEVALANCHE_APPEARANCE_PRESET_SWATCH_LIMIT) break
  }
  const presets = Object.freeze(
    [...byValue].map(([value, label]) => Object.freeze({ id: value, label, value })),
  )
  PRESET_CACHE.set(key, presets)
  return presets
}

/**
 * The accents the first-run setup offers: the shortlist, with the accent of the
 * theme in use first when the cap left it out (Onyx, the theme a new
 * installation starts on, is last in the catalog).
 */
export function listCodevalancheOnboardingAccents(
  codeThemeId: string,
  variant: CodevalancheAppearanceVariant,
): readonly CodevalancheAppearanceColorPreset[] {
  const presets = listCodevalancheAppearanceColorPresets("accent", variant)
  const value = getCodevalancheCodeThemeSeeds(codeThemeId, variant).accent
  if (presets.some((preset) => preset.value === value)) return presets
  const label = nameCodevalancheAppearanceColor("accent", variant, value) ?? value
  return [{ id: value, label, value }, ...presets].slice(0, CODEVALANCHE_APPEARANCE_PRESET_SWATCH_LIMIT)
}

/**
 * What to CALL a colour: the first catalog theme that uses it on this axis, or
 * null when no theme does.
 *
 * Scans the whole catalog, not the shortlist. The shortlist is capped for
 * layout reasons, and a colour that fell off the end of it is still a colour
 * with a name -- letting the cap decide what is nameable would mean the ninth
 * theme's accent silently started rendering as a hex code.
 */
export function nameCodevalancheAppearanceColor(
  rowId: CodevalancheAppearanceColorRowId,
  variant: CodevalancheAppearanceVariant,
  value: string,
): string | null {
  const normalized = normalizeCodevalancheHex(value)
  if (normalized === null) return null
  for (const option of listCodevalancheCodeThemes(variant)) {
    if (getCodevalancheCodeThemeSeeds(option.id, variant)[rowId] === normalized) return option.label
  }
  return null
}

// ---------------------------------------------------------------------------
// Fonts and mode
// ---------------------------------------------------------------------------

export type CodevalancheAppearanceFontOption = {
  readonly id: string
  readonly label: string
  /** null means "no override": the derivation's own default stack applies. */
  readonly value: string | null
}

export const CODEVALANCHE_APPEARANCE_UI_FONT_OPTIONS: readonly CodevalancheAppearanceFontOption[] = Object.freeze([
  { id: "default", label: "Codevalanche default", value: null },
  { id: "inter", label: "Inter", value: "Inter" },
  { id: "segoe", label: "Segoe UI", value: "Segoe UI" },
  { id: "system", label: "System UI", value: "system-ui" },
])

export const CODEVALANCHE_APPEARANCE_CODE_FONT_OPTIONS: readonly CodevalancheAppearanceFontOption[] = Object.freeze([
  { id: "default", label: "Codevalanche default", value: null },
  { id: "jetbrains", label: "JetBrains Mono", value: "JetBrains Mono" },
  { id: "cascadia", label: "Cascadia Code", value: "Cascadia Code" },
  { id: "consolas", label: "Consolas", value: "Consolas" },
])

export type CodevalancheAppearanceModeOption = {
  readonly value: CodevalancheThemeState["preference"]
  readonly label: string
  readonly description: string
}

export const CODEVALANCHE_APPEARANCE_MODE_OPTIONS: readonly CodevalancheAppearanceModeOption[] = Object.freeze([
  { value: "light", label: "Light", description: "Always use the light pack." },
  { value: "dark", label: "Dark", description: "Always use the dark pack." },
  {
    value: "system",
    label: "System",
    description: "Follow the operating system and switch packs when it does.",
  },
])

export const CODEVALANCHE_APPEARANCE_DENSITY_OPTIONS = Object.freeze(
  CODEVALANCHE_UI_DENSITIES.map((value) => Object.freeze({
    value,
    label: value === "compact" ? "Compact" : value === "comfortable" ? "Comfortable" : "Spacious",
  })),
)

// ---------------------------------------------------------------------------
// Control rows
// ---------------------------------------------------------------------------

export type CodevalancheAppearanceRowId =
  | "textScale"
  | "reduceMotion"
  | "mode"
  | "theme"
  | "accent"
  | "surface"
  | "ink"
  | "contrast"
  | "uiDensity"
  | "chatFontSize"
  | "terminalFontSize"
  | "nativeFontSmoothing"
  | "uiFont"
  | "codeFont"
  | "opaqueWindows"
  | "appIcon"
  | "reset"
  | "newBar"
  | "uiGallery"
  | "screenReader"

type CodevalancheAppearanceRowKind =
  | "mode"
  | "catalog"
  | "color"
  | "slider"
  | "number"
  | "toggle"
  | "font"
  | "icon"
  | "action"

export type CodevalancheAppearanceControlRow = {
  readonly id: CodevalancheAppearanceRowId
  readonly kind: CodevalancheAppearanceRowKind
  readonly label: string
  /**
   * One line that says what the label does not, or null when the label and the
   * control already say it all (owner, 12 Oct 2026: no row restates itself).
   */
  readonly description: string | null
  readonly disabled: boolean
  /**
   * Why the row is dead, in the user's words. A disabled control with no reason
   * beside it is the defect: the user reads it as broken and files a bug that
   * is really a setting two rows up.
   */
  readonly disabledReason: string | null
}

export type CodevalancheAppearanceRowOptions = {
  /** What the OS reports right now. Only consulted when the preference is "system". */
  readonly systemDark?: boolean
  /** False when no share adapter was supplied, so the row is honestly dead. */
  readonly shareEnabled?: boolean
  /**
   * False in a browser tab, where no process owns a dock or taskbar tile.
   *
   * The row still renders, because a control that vanishes teaches nothing:
   * it renders dead, with the reason beside it.
   */
  readonly appIconEnabled?: boolean
}

/**
 * Enumerate the rows for a given state.
 *
 * Totality is the property the test enforces: EVERY row carries a label, and a
 * description is either a line the label does not already say or an explicit
 * null, so adding a row without deciding its copy is RED rather than a blank
 * line in the settings panel.
 */
export function listCodevalancheAppearanceControlRows(
  state: CodevalancheThemeState,
  options: CodevalancheAppearanceRowOptions = {},
): readonly CodevalancheAppearanceControlRow[] {
  const variant = resolveCodevalancheAppearanceVariant(state, options.systemDark === true)
  const appIconEnabled = options.appIconEnabled !== false
  const modified = isCodevalancheThemeVariantModified(state, variant)
  const themeCount = listCodevalancheCodeThemes(variant).length

  return Object.freeze([
    // The three mode tiles name themselves; a sentence listing them was the repetition the owner removed.
    buildRow("mode", "mode", "Theme mode", null, false, null),
    buildRow(
      "theme",
      "catalog",
      "Theme",
      `${themeCount} palettes available in ${variant}. Picking one re-colours the whole app, not just code.`,
      false,
      null,
    ),
    buildRow("accent", "color", "Accent", `Buttons, focus rings, and selection in the ${variant} pack.`, false, null),
    buildRow("surface", "color", "Surface", `The page and panel background of the ${variant} pack.`, false, null),
    buildRow(
      "ink",
      "color",
      "Text",
      `Body text of the ${variant} pack. Codevalanche checks it stays readable on the surface.`,
      false,
      null,
    ),
    buildRow(
      "contrast",
      "slider",
      "Contrast",
      `Border and secondary-text strength, from ${CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS.min} to ${CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS.max}.`,
      false,
      null,
    ),
    buildRow(
      "uiFont",
      "font",
      "Interface font",
      null,
      false,
      null,
    ),
    buildRow("codeFont", "font", "Code font", "The font used for code, diffs, and the terminal.", false, null),
    buildRow(
      "uiDensity",
      "mode",
      "UI density",
      "Control spacing in the workspace, composer, chat gutters, and settings rows without changing font size.",
      false,
      null,
    ),
    buildRow(
      "chatFontSize",
      "number",
      "Base font size",
      "Adjust app text in pixels. Chat and UI typography scale proportionally from this value.",
      false,
      null,
    ),
    buildRow(
      "terminalFontSize",
      "number",
      "Terminal font size",
      "Adjust terminal text independently from the app and chat font size.",
      false,
      null,
    ),
    buildRow(
      "nativeFontSmoothing",
      "toggle",
      "Font smoothing",
      "Use macOS-style antialiasing for lighter, crisper text rendering on macOS.",
      false,
      null,
    ),
    // Time format used to live here, and it wrote to the appearance store in
    // this window's local storage. It now lives in Settings > General >
    // Language and time, backed by the settings file, because the clock and the
    // interface language are one decision and there must be exactly one place
    // that owns it. `theme-state.timestampFormat` survives as a one-way
    // projection target for surfaces that still read it; nothing writes it but
    // the localization runtime.
    buildRow(
      "opaqueWindows",
      "toggle",
      "Translucent sidebar",
      "Use transparency for the sidebar where the platform provides a native vibrancy layer.",
      false,
      null,
    ),
    buildRow(
      "appIcon",
      "icon",
      "App icon",
      "Choose the icon Codevalanche uses in the dock or taskbar.",
      !appIconEnabled,
      appIconEnabled
        ? null
        : "Available in the Codevalanche app, which owns the dock and taskbar tile.",
    ),
    buildRow(
      "reset",
      "action",
      `Reset the ${variant} pack`,
      `Return the ${variant} pack to Codevalanche's defaults. The other pack is untouched.`,
      !modified,
      modified ? null : `The ${variant} pack is already at its defaults.`,
    ),
  ])
}

/**
 * Build the rows for one explicit pack in the dual-pack editor.
 *
 * The global preference tells us which pack is projected, but it must not make
 * the inactive card describe or reset the active pack. Pinning the preference
 * to the card's own variant keeps both cards honest while preserving every
 * other saved appearance field.
 */
export function listCodevalancheAppearanceThemePackControlRows(
  state: CodevalancheThemeState,
  variant: CodevalancheThemeVariant,
  options: CodevalancheAppearanceRowOptions = {},
): readonly CodevalancheAppearanceControlRow[] {
  return listCodevalancheAppearanceControlRows(
    { ...state, preference: variant },
    options,
  )
}

function buildRow(
  id: CodevalancheAppearanceRowId,
  kind: CodevalancheAppearanceRowKind,
  label: string,
  description: string | null,
  disabled: boolean,
  disabledReason: string | null,
): CodevalancheAppearanceControlRow {
  return Object.freeze({ id, kind, label, description, disabled, disabledReason })
}

export function findCodevalancheAppearanceControlRow(
  rows: readonly CodevalancheAppearanceControlRow[],
  id: CodevalancheAppearanceRowId,
): CodevalancheAppearanceControlRow {
  const found = rows.find((candidate) => candidate.id === id)
  // Fail loud: a missing row means the enumeration and the panel disagree, and
  // a silently absent control is worse than a crash in a settings dialog.
  if (!found) throw new CodevalancheStudioError(`codevalanche_appearance_row_missing:${id}`)
  return found
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

function resolveCodevalancheAppearanceVariant(
  state: CodevalancheThemeState,
  systemDark: boolean,
): CodevalancheAppearanceVariant {
  return resolveCodevalancheThemeVariant(state.preference, systemDark)
}

/**
 * The seeds the derivation actually receives.
 *
 * `systemUiFont` is applied HERE and nowhere else: the stored pack keeps the
 * user's chosen interface font so turning the toggle back off restores it,
 * while the seeds handed to the derivation carry `ui: "system-ui"` and the
 * native stack wins ahead of Codevalanche's bundled fallback. `null` cannot encode
 * this choice because it deliberately means "keep the bundled app stack" to
 * ordinary theme packs. Clearing the stored value instead would make the toggle
 * destructive, and there is no undo in a settings screen.
 */
export { buildCodevalancheAppearanceThemeSeeds } from "../../../lib/ui/codevalancheAppearanceProjection.ts"

// ---------------------------------------------------------------------------
// Readability -- the guard on hand-editing a colour
// ---------------------------------------------------------------------------

export type CodevalancheAppearanceReadability =
  | { readonly ratio: number; readonly verdict: "ok" | "low" | "unreadable" }
  | { readonly ratio: null; readonly verdict: "unknown" }

/**
 * WCAG contrast ratio between the pack's ink and its surface.
 *
 * The defect this catches is the one-way door: a user picks a pale ink on a
 * pale surface, the app repaints immediately, and now the settings panel that
 * would let them undo it is invisible too. The panel warns before that; it does
 * not refuse, because refusing to apply a colour a user asked for is its own
 * defect. The escape hatch is the theme picker, which stays reachable.
 *
 * "unknown" is a real answer, not a fallback. A colour this cannot parse has NO
 * ratio, and inventing one -- treating it as black, say -- would make the
 * warning confidently wrong in whichever direction the guess happened to fall.
 *
 * Only the verdict is returned: no screen draws a sentence for it today, and
 * Astra 112 retired the unused warning strings. A panel that shows the warning
 * words it from Settings keys at that point.
 */
export function evaluateCodevalancheAppearanceReadability(seeds: CodevalancheThemeSeeds): CodevalancheAppearanceReadability {
  const ratio = codevalancheAppearanceContrastRatio(seeds.ink, seeds.surface)
  if (ratio === null) {
    return Object.freeze({
      ratio: null,
      verdict: "unknown",
    })
  }
  if (ratio >= 4.5) return Object.freeze({ ratio, verdict: "ok" })
  if (ratio >= 3) {
    return Object.freeze({
      ratio,
      verdict: "low",
    })
  }
  return Object.freeze({
    ratio,
    verdict: "unreadable",
  })
}

function codevalancheAppearanceContrastRatio(left: string, right: string): number | null {
  const a = relativeLuminance(left)
  const b = relativeLuminance(right)
  if (a === null || b === null) return null
  const lighter = Math.max(a, b)
  const darker = Math.min(a, b)
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100
}

function relativeLuminance(hex: string): number | null {
  const normalized = normalizeCodevalancheHex(hex)
  if (normalized === null) return null
  // Alpha is ignored on purpose: a translucent ink over an unknown backdrop has
  // no single ratio, and guessing one would make the warning lie.
  const channel = (offset: number) => {
    const scaled = Number.parseInt(normalized.slice(offset, offset + 2), 16) / 255
    return scaled <= 0.03928 ? scaled / 12.92 : Math.pow((scaled + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

/**
 * One line describing what the user has chosen.
 *
 * Leads with the mode and the THEME, because after the catalog landed the theme
 * is the choice a user actually made -- the individual seeds are what they
 * nudged afterwards. Reads the RESOLVED variant, not the preference, so a
 * "system" user can see which pack they are editing without opening both.
 */
export function describeAppearanceSelection(state: CodevalancheThemeState, systemDark = false): string {
  const variant = resolveCodevalancheAppearanceVariant(state, systemDark)
  const seeds = state.seeds[variant]
  const modeLabel =
    CODEVALANCHE_APPEARANCE_MODE_OPTIONS.find((option) => option.value === state.preference)?.label ?? state.preference
  const modePart = state.preference === "system" ? `${modeLabel} (${variant} right now)` : modeLabel
  const theme = describeCodevalancheAppearanceThemeSelection(state, variant)
  const parts = [modePart, theme.display]

  // The individual seeds are spelled out ONLY once the user has edited away
  // from the theme. While the pack still is the theme, listing them repeats
  // the theme name three times in different words, and the shipped default
  // would announce itself as a row of raw hex codes -- which reads as an
  // unfinished screen rather than as a deliberate palette.
  if (theme.customised) {
    parts.push(
      `Accent ${nameCodevalancheAppearanceColor("accent", variant, seeds.accent) ?? seeds.accent}`,
      `Surface ${nameCodevalancheAppearanceColor("surface", variant, seeds.surface) ?? seeds.surface}`,
      `Text ${nameCodevalancheAppearanceColor("ink", variant, seeds.ink) ?? seeds.ink}`,
    )
  }

  parts.push(
    `Contrast ${seeds.contrast}`,
    `Interface font ${state.systemUiFont ? "System" : seeds.fonts.ui ?? "Codevalanche default"}`,
    `Code font ${seeds.fonts.code ?? "Codevalanche default"}`,
    seeds.opaqueWindows ? "Opaque panels" : "Translucent panels",
  )
  return parts.join(" · ")
}
