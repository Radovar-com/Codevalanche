/**
 * Persisted appearance choices, palette vocabulary, safe normalization and migrations.
 * Storage is read before React hydrates, so invalid fields fall back to usable
 * defaults. Palette derivation lives in theme-derivation.ts and runtime projection
 * lives in codevalancheAppearanceRuntime.ts. Theme sharing is retired.
 */

import type { ThemeMode } from "./theme-tokens.ts"
import {
  clampChatFontSizePx,
  clampTerminalFontSizePx,
} from "./typography-scale.ts"

/**
 * A concrete appearance a surface can render. Aliased to Codevalanche's `ThemeMode`
 * rather than redeclared: two spellings of "light or dark" would be two
 * vocabularies that can drift.
 */
export type CodevalancheThemeVariant = ThemeMode

/**
 * What the USER chose, which is not the same thing as what renders. "system"
 * has no appearance of its own -- it defers to the OS -- so it cannot be a
 * `CodevalancheThemeVariant`. Collapsing the two is how a settings screen ends up
 * unable to show "System" as selected once the OS is dark.
 */
export type CodevalancheThemePreference = "light" | "dark" | "system"

export const CODEVALANCHE_UI_DENSITIES = ["compact", "comfortable", "spacious"] as const
export type CodevalancheUiDensity = (typeof CODEVALANCHE_UI_DENSITIES)[number]
export const DEFAULT_CODEVALANCHE_UI_DENSITY: CodevalancheUiDensity = "comfortable"

const CODEVALANCHE_TIMESTAMP_FORMATS = ["locale", "12-hour", "24-hour"] as const
export type CodevalancheTimestampFormat = (typeof CODEVALANCHE_TIMESTAMP_FORMATS)[number]
const DEFAULT_CODEVALANCHE_TIMESTAMP_FORMAT: CodevalancheTimestampFormat = "locale"

export interface CodevalancheThemeFonts {
  /** UI font stack, or `null` for the platform default. Never `""`. */
  readonly ui: string | null
  /** Monospace font stack, or `null` for the platform default. Never `""`. */
  readonly code: string | null
}

interface CodevalancheThemeSemanticColors {
  readonly diffAdded: string
  readonly diffRemoved: string
  readonly skill: string
}

/**
 * The seed set a theme is generated FROM.
 *
 * These are the only values a user picks; everything else is derived from them
 * by `deriveCodevalancheThemeTokens`. Keeping the authored surface this small is the
 * point: a user who can set ~10 values cannot author an unreadable theme by
 * getting one of 200 tokens wrong.
 *
 * SHAPE CONTRACT: this must stay structurally identical to the `CodevalancheThemeSeeds`
 * the derivation layer consumes. If the two drift, the state layer will hand the
 * derivation layer an object it type-checks against but cannot read.
 */
export interface CodevalancheThemeSeeds {
  /** 6-digit lowercase hex. */
  readonly accent: string
  /** 6-digit lowercase hex. */
  readonly surface: string
  /** 6-digit lowercase hex. */
  readonly ink: string
  /** Integer 0-100. */
  readonly contrast: number
  readonly fonts: CodevalancheThemeFonts
  readonly semantic: CodevalancheThemeSemanticColors
  readonly opaqueWindows: boolean
}

/** One editable palette: a variant's seeds and selected code theme. */
export interface CodevalancheThemePack {
  readonly codeThemeId: string
  readonly seeds: CodevalancheThemeSeeds
}

/** Everything a user's appearance choices consist of. */
export interface CodevalancheThemeState {
  readonly seeds: Readonly<Record<CodevalancheThemeVariant, CodevalancheThemeSeeds>>
  readonly codeThemeIds: Readonly<Record<CodevalancheThemeVariant, string>>
  readonly preference: CodevalancheThemePreference
  /** Ignore the pack's custom UI font and let the native system stack apply. */
  readonly systemUiFont: boolean
  /** Global spacing preference; intentionally shared by light and dark packs. */
  readonly uiDensity: CodevalancheUiDensity
  readonly textScalePercent: number
  readonly reduceMotion: boolean
  /** App text base in pixels; independent from the terminal's grid font. */
  readonly chatFontSizePx: number
  /** xterm grid font size in pixels. */
  readonly terminalFontSizePx: number
  /** Free-form terminal font family or stack; empty means the bundled default. */
  readonly terminalFontFamily: string
  /** macOS-only rendering preference; ignored safely on other platforms. */
  readonly nativeFontSmoothing: boolean
  /** Hour cycle for Studio timestamps; `locale` delegates to the OS/browser. */
  readonly timestampFormat: CodevalancheTimestampFormat
}

export interface CodevalancheCodeThemeOption {
  readonly id: string
  readonly label: string
  readonly variants: readonly CodevalancheThemeVariant[]
}

/** A partial seed update. Nested groups merge; absent keys are untouched. */
export interface CodevalancheThemeSeedPatch {
  readonly accent?: string
  readonly surface?: string
  readonly ink?: string
  readonly contrast?: number
  readonly fonts?: Partial<CodevalancheThemeFonts>
  readonly semantic?: Partial<CodevalancheThemeSemanticColors>
  readonly opaqueWindows?: boolean
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * The localStorage key for the FULL appearance state.
 *
 * Deliberately NOT `"theme"`, and the reason is a data-loss bug, not tidiness.
 * `lib/theme-provider.tsx` hydrates like this:
 *
 *     const stored = localStorage.getItem("theme")
 *     const initial = stored === "light" || stored === "dark" || stored === "system"
 *       ? stored : "system"
 *     if (initial !== stored) localStorage.setItem("theme", initial)
 *
 * It does not merely ignore a value it cannot read — it OVERWRITES it. Sharing
 * the key would mean the provider erased the user's entire theme (seeds, code
 * theme, fonts) on the next mount and replaced it with the string "system".
 * Silent, total, and only visible after a restart.
 *
 * So the two stores are split by owner: `"theme"` stays the provider's bare
 * light/dark/system preference, and the seeds live here. The preference is
 * still mirrored back to the provider on change, so there is one source of
 * truth for "which variant am I in" and no writer fights another.
 *
 * `CODEVALANCHE_THEME_PREFERENCE_STORAGE_KEY` names the provider's key so the
 * migration in `parseStoredCodevalancheThemeState` can still read an existing bare
 * preference and carry it forward — the upgrade path survives the split.
 */
export const CODEVALANCHE_THEME_STORAGE_KEY = "codevalanche-appearance-v1"

/** The provider's own key. Read for migration; never written by this module. */
export const CODEVALANCHE_THEME_PREFERENCE_STORAGE_KEY = "theme"
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
/** Both variants, for tests and for iterating a settings screen. */
export const CODEVALANCHE_THEME_VARIANTS: readonly CodevalancheThemeVariant[] = ["light", "dark"]

/**
 * A catalog row. Compact on purpose: `contrast` is 0, fonts are absent and
 * windows are translucent for all but a handful of themes, so spelling those
 * out 43 times would bury the ~6 values that actually differ per theme.
 */
interface CodevalancheCodeThemeSeedRow {
  readonly accent: string
  readonly surface: string
  readonly ink: string
  readonly diffAdded: string
  readonly diffRemoved: string
  readonly skill: string
  readonly contrast?: number
  readonly fontUi?: string
  readonly fontCode?: string
  readonly opaqueWindows?: boolean
}

export const DEFAULT_CODEVALANCHE_CODE_THEME_ID = "codevalanche"

// ---------------------------------------------------------------------------
// Studio palettes approved on 17 November 2026. Picker IDs are persisted across releases.
const CODEVALANCHE_CODE_THEME_SEEDS: Readonly<
  Record<string, Readonly<Partial<Record<CodevalancheThemeVariant, CodevalancheCodeThemeSeedRow>>>>
> & { readonly codevalanche: Readonly<Record<"light" | "dark", CodevalancheCodeThemeSeedRow>> } = {
  codevalanche: {
    light: { accent: "#87501c", surface: "#fafafa", ink: "#17181a", diffAdded: "#14673e", diffRemoved: "#b32f43", skill: "#8044a1" },
    dark: { accent: "#ffc894", surface: "#101010", ink: "#f5f5f5", diffAdded: "#66d997", diffRemoved: "#ff898b", skill: "#bf98ff" },
  },
  obsidian: {
    light: { accent: "#255cc4", surface: "#ffffff", ink: "#111622", diffAdded: "#157a54", diffRemoved: "#bd2c44", skill: "#6b47b8" },
    dark: { accent: "#6ba3f7", surface: "#12161f", ink: "#f1f4fa", diffAdded: "#4cc393", diffRemoved: "#e06377", skill: "#a994f7" },
  },
  titanium: {
    light: { accent: "#0f7670", surface: "#ffffff", ink: "#0f1719", diffAdded: "#157a54", diffRemoved: "#bd2c44", skill: "#6b47b8" },
    dark: { accent: "#4ad1c7", surface: "#15171b", ink: "#f3f5f7", diffAdded: "#4cc393", diffRemoved: "#e06377", skill: "#a994f7" },
  },
  bronze: {
    light: { accent: "#9c5b19", surface: "#fdfcfa", ink: "#1a1714", diffAdded: "#157a54", diffRemoved: "#bd2c44", skill: "#6b47b8" },
    dark: { accent: "#e2ad68", surface: "#17171c", ink: "#f5f2ec", diffAdded: "#4cc393", diffRemoved: "#e06377", skill: "#a994f7" },
  },
  terracotta: {
    light: { accent: "#98401c", surface: "#fffefd", ink: "#17181a", diffAdded: "#14673e", diffRemoved: "#a82d40", skill: "#7c429c" },
    dark: { accent: "#ff9466", surface: "#171616", ink: "#f5f5f5", diffAdded: "#66d997", diffRemoved: "#ff8688", skill: "#be96ff" },
  },
  cobalt: {
    light: { accent: "#185ca2", surface: "#ffffff", ink: "#17181a", diffAdded: "#14673e", diffRemoved: "#aa2e41", skill: "#7e439e" },
    dark: { accent: "#6aaaff", surface: "#101317", ink: "#f5f5f5", diffAdded: "#66d997", diffRemoved: "#ff8587", skill: "#be96ff" },
  },
  indigo: {
    light: { accent: "#5344a8", surface: "#fefeff", ink: "#17181a", diffAdded: "#14673e", diffRemoved: "#a72d40", skill: "#7b429a", fontUi: "Inter", opaqueWindows: true },
    dark: { accent: "#a8a0ff", surface: "#141418", ink: "#f5f5f5", diffAdded: "#66d997", diffRemoved: "#ff8587", skill: "#be96ff", fontUi: "Inter", opaqueWindows: true },
  },
  slate: {
    light: { accent: "#363633", surface: "#ffffff", ink: "#17181a", diffAdded: "#14673e", diffRemoved: "#a82d40", skill: "#7c429c", opaqueWindows: true },
    dark: { accent: "#ececec", surface: "#181818", ink: "#f5f5f5", diffAdded: "#66d997", diffRemoved: "#fd9fa0", skill: "#caaafd", opaqueWindows: true },
  },
  ruby: {
    light: { accent: "#9f2d4d", surface: "#ffffff", ink: "#17181a", diffAdded: "#14673e", diffRemoved: "#a72d40", skill: "#7b429a", fontUi: "Inter", fontCode: "\"Jetbrains Mono\"" },
    dark: { accent: "#ff8193", surface: "#161516", ink: "#f5f5f5", diffAdded: "#66d997", diffRemoved: "#ff8587", skill: "#be96ff", fontUi: "Inter", fontCode: "\"Jetbrains Mono\"" },
  },
  onyx: {
    light: { accent: "#292b30", surface: "#ffffff", ink: "#17181a", diffAdded: "#14673e", diffRemoved: "#a82d40", skill: "#7c429c", fontUi: "Geist, Inter", fontCode: "\"Geist Mono\", ui-monospace, \"SFMono-Regular\"", opaqueWindows: true },
    dark: { accent: "#f2f3f5", surface: "#101011", ink: "#f5f5f5", diffAdded: "#66d997", diffRemoved: "#fe9495", skill: "#c5a1fe", fontUi: "Geist, Inter", fontCode: "\"Geist Mono\", ui-monospace, \"SFMono-Regular\"", opaqueWindows: true },
  },
}

/**
 * Which fields a code theme ASSERTS when it is selected.
 *
 * Not derivable from the seed values, which is the whole reason it is a separate
 * table: a pack can assert `fonts.code` even though its seed leaves it `null`,
 * because selecting that pack clears a custom code font rather than keeping it.
 * Anything a theme does not assert survives selection -- a user who set contrast
 * to 40 keeps 40 when they switch themes, which is what "the theme changes the
 * colours" means to them.
 */
const CODEVALANCHE_CODE_THEME_ASSERTIONS: Readonly<
  Record<
    string,
    Readonly<
      Partial<
        Record<
          CodevalancheThemeVariant,
          {
            readonly contrast?: true
            readonly fonts?: { readonly ui?: true; readonly code?: true }
            readonly opaqueWindows?: true
          }
        >
      >
    >
  >
> = {
  indigo: {
    light: { fonts: { ui: true }, opaqueWindows: true },
    dark: { fonts: { ui: true }, opaqueWindows: true },
  },
  slate: {
    light: { fonts: { ui: true, code: true }, opaqueWindows: true },
    dark: { fonts: { ui: true, code: true }, opaqueWindows: true },
  },
  ruby: {
    light: { fonts: { ui: true, code: true }, opaqueWindows: true },
    dark: { fonts: { ui: true, code: true }, opaqueWindows: true },
  },
  onyx: {
    light: { contrast: true, fonts: { ui: true, code: true }, opaqueWindows: true },
    dark: { contrast: true, fonts: { ui: true, code: true }, opaqueWindows: true },
  },
}

/** Every code theme Codevalanche ships, in picker order. */
export const CODEVALANCHE_CODE_THEME_OPTIONS: readonly CodevalancheCodeThemeOption[] = [
  { id: "codevalanche", label: "Codevalanche", variants: ["light", "dark"] },
  { id: "obsidian", label: "Obsidian", variants: ["light", "dark"] },
  { id: "titanium", label: "Titanium", variants: ["light", "dark"] },
  { id: "bronze", label: "Bronze", variants: ["light", "dark"] },
  { id: "terracotta", label: "Terracotta", variants: ["light", "dark"] },
  { id: "cobalt", label: "Cobalt", variants: ["light", "dark"] },
  { id: "indigo", label: "Indigo", variants: ["light", "dark"] },
  { id: "slate", label: "Slate", variants: ["light", "dark"] },
  { id: "ruby", label: "Ruby", variants: ["light", "dark"] },
  { id: "onyx", label: "Onyx", variants: ["light", "dark"] },
]

// ---------------------------------------------------------------------------
// Own-property reads
// ---------------------------------------------------------------------------

/**
 * Read a key ONLY if the object owns it.
 *
 * Not paranoia, and not redundant with `isRecord`. Two live shapes make a plain
 * `value[key]` wrong here. First, an object literal inherits `Object.prototype`,
 * so a table lookup with an attacker-chosen key returns a FUNCTION: this exact
 * defect shipped in this repo, where `resolveProviderBrandId("toString")`
 * returned `Object.prototype.toString` and the caller's `=== null` guard missed
 * it (see `lib/ui/provider-brand-identity.ts`). Second, a stored value whose
 * prototype was set -- `{ __proto__: { preference: "dark" } }` -- would otherwise
 * have its INHERITED fields adopted as if the user had chosen them. Own
 * properties only: what the user did not set, they do not get.
 */
function readOwn(source: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(source, key) ? source[key] : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Replace one variant's entry, spelling BOTH keys out.
 *
 * `{ ...record, [variant]: value }` looks equivalent and is not: a computed key
 * of a union type widens the result to a string index signature, which drops the
 * compiler's proof that both variants are still present. Writing both keys keeps
 * "a state always has a light AND a dark entry" a type-level fact rather than
 * something every mutator has to be trusted to preserve.
 */
function withVariant<T>(
  record: Readonly<Record<CodevalancheThemeVariant, T>>,
  variant: CodevalancheThemeVariant,
  value: T,
): Readonly<Record<CodevalancheThemeVariant, T>> {
  return variant === "light"
    ? { light: value, dark: record.dark }
    : { light: record.light, dark: value }
}

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

function isCodevalancheThemePreference(value: unknown): value is CodevalancheThemePreference {
  return value === "light" || value === "dark" || value === "system"
}

function isCodevalancheUiDensity(value: unknown): value is CodevalancheUiDensity {
  return typeof value === "string" && CODEVALANCHE_UI_DENSITIES.includes(value as CodevalancheUiDensity)
}

export function normalizeCodevalancheUiDensity(
  value: unknown,
  fallback: CodevalancheUiDensity = DEFAULT_CODEVALANCHE_UI_DENSITY,
): CodevalancheUiDensity {
  return isCodevalancheUiDensity(value) ? value : fallback
}

/**
 * Strips CSS-breaking characters from a terminal font stack. The result
 * preserves normal whitespace while removing characters that could turn a
 * custom-property value into another CSS declaration.
 */
function normalizeCodevalancheTerminalFontFamily(value: unknown): string {
  if (typeof value !== "string") return ""
  return value.replace(/[;{}<>\r\n]/g, "").slice(0, 256)
}

/**
 * The variant that actually renders.
 *
 * Total over all six (preference, systemDark) combinations by construction: the
 * only branch is on "system", and both sides of it return a variant. There is no
 * input for which this returns undefined, which is what lets the first-paint
 * script (`lib/theme-script.tsx`) commit to a class before React exists.
 */
export function resolveCodevalancheThemeVariant(
  preference: CodevalancheThemePreference,
  systemDark: boolean,
): CodevalancheThemeVariant {
  if (preference === "system") return systemDark ? "dark" : "light"
  return preference
}

/** Code themes offering `variant`, in picker order. */
export function listCodevalancheCodeThemes(
  variant: CodevalancheThemeVariant,
): readonly CodevalancheCodeThemeOption[] {
  return CODEVALANCHE_CODE_THEME_OPTIONS.filter((option) => option.variants.includes(variant))
}

/**
 * Membership over the ARRAY, not the seed table. A theme is offered only if the
 * catalog lists it for that variant, so a seed row nobody advertises can never be
 * reached by id -- and `hasOwnProperty` on the table cannot be the whole answer,
 * because the table has rows for variants an option does not offer.
 */
export function isCodevalancheCodeThemeAvailable(
  codeThemeId: unknown,
  variant: CodevalancheThemeVariant,
): boolean {
  if (typeof codeThemeId !== "string") return false
  const candidate = codeThemeId.trim().toLowerCase()
  return CODEVALANCHE_CODE_THEME_OPTIONS.some(
    (option) => option.id === candidate && option.variants.includes(variant),
  )
}

export function normalizeCodevalancheCodeThemeId(
  codeThemeId: unknown,
  variant: CodevalancheThemeVariant,
  fallback: string = DEFAULT_CODEVALANCHE_CODE_THEME_ID,
): string {
  if (isCodevalancheCodeThemeAvailable(codeThemeId, variant)) return (codeThemeId as string).trim().toLowerCase()
  const renamed = typeof codeThemeId === "string" ? RENAMED_CODE_THEME_IDS[codevalancheLegacyFingerprint(codeThemeId)] : undefined
  return renamed && isCodevalancheCodeThemeAvailable(renamed, variant) ? renamed : fallback
}

// ---------------------------------------------------------------------------
// What earlier builds wrote
// ---------------------------------------------------------------------------

/**
 * FNV-1a (32-bit) of the trimmed, lower-cased text, as eight hex digits.
 *
 * Earlier builds stored pack ids and colour tuples that this build no longer
 * ships. To keep reading those profiles without carrying the retired names and
 * colours in the source, each one is recognised by this fingerprint. The same
 * function runs in the first-paint script (lib/theme-script-source.ts), so both
 * readers agree.
 */
export function codevalancheLegacyFingerprint(text: string): string {
  const value = text.trim().toLowerCase()
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}

/** Pack ids written by 1.1.75 and earlier, now shipped under a new id with the same colours. */
const RENAMED_CODE_THEME_IDS: Readonly<Record<string, string>> = Object.freeze({
  "3bdf7b2b": "terracotta",
  "22dc7932": "cobalt",
  "d00594c0": "indigo",
  "8d579a04": "slate",
  "81d6a0e0": "ruby",
  "9400450a": "onyx",
})

/** Pack ids removed before 1.1.71; a profile still on one returns to the default pack. */
const RETIRED_CODE_THEME_FINGERPRINTS: ReadonlySet<string> = new Set([
  "1ef75d58", "29f5ba50", "15c2f8ec", "ba2719ef", "ebe3365f", "b950ed22", "c831a61c", "46204ec3", "ca96590a", "ac8b2c34", "0ba4a27e",
])

function isRetiredCodevalancheCodeThemeId(codeThemeId: unknown): boolean {
  return typeof codeThemeId === "string" && RETIRED_CODE_THEME_FINGERPRINTS.has(codevalancheLegacyFingerprint(codeThemeId))
}

/** For the first-paint script, which cannot import this module. */
export const CODEVALANCHE_RENAMED_CODE_THEME_FINGERPRINTS = RENAMED_CODE_THEME_IDS
export const CODEVALANCHE_RETIRED_CODE_THEME_FINGERPRINTS: readonly string[] = [...RETIRED_CODE_THEME_FINGERPRINTS]

// ---------------------------------------------------------------------------
// Seed catalog
// ---------------------------------------------------------------------------

function lookupSeedRow(
  codeThemeId: string,
  variant: CodevalancheThemeVariant,
): CodevalancheCodeThemeSeedRow | null {
  if (!Object.prototype.hasOwnProperty.call(CODEVALANCHE_CODE_THEME_SEEDS, codeThemeId)) return null
  const byVariant = CODEVALANCHE_CODE_THEME_SEEDS[codeThemeId]
  if (!isRecord(byVariant)) return null
  if (!Object.prototype.hasOwnProperty.call(byVariant, variant)) return null
  const row = byVariant[variant]
  return isRecord(row) ? (row as unknown as CodevalancheCodeThemeSeedRow) : null
}

function expandSeedRow(row: CodevalancheCodeThemeSeedRow): CodevalancheThemeSeeds {
  return {
    accent: row.accent,
    surface: row.surface,
    ink: row.ink,
    contrast: row.contrast ?? 0,
    fonts: { ui: row.fontUi ?? null, code: row.fontCode ?? null },
    semantic: { diffAdded: row.diffAdded, diffRemoved: row.diffRemoved, skill: row.skill },
    opaqueWindows: row.opaqueWindows ?? false,
  }
}

/** The default seeds per variant: Codevalanche's own palette. */
export const DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT: Readonly<
  Record<CodevalancheThemeVariant, CodevalancheThemeSeeds>
> = {
  light: expandSeedRow(CODEVALANCHE_CODE_THEME_SEEDS.codevalanche.light),
  dark: expandSeedRow(CODEVALANCHE_CODE_THEME_SEEDS.codevalanche.dark),
}

export const DEFAULT_CODEVALANCHE_THEME_STATE: CodevalancheThemeState = {
  seeds: {
    light: DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT.light,
    dark: DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT.dark,
  },
  codeThemeIds: {
    light: DEFAULT_CODEVALANCHE_CODE_THEME_ID,
    dark: DEFAULT_CODEVALANCHE_CODE_THEME_ID,
  },
  preference: "system",
  systemUiFont: true,
  uiDensity: DEFAULT_CODEVALANCHE_UI_DENSITY,
  textScalePercent: 100,
  reduceMotion: false,
  chatFontSizePx: 14,
  terminalFontSizePx: 12,
  terminalFontFamily: "",
  nativeFontSmoothing: false,
  timestampFormat: DEFAULT_CODEVALANCHE_TIMESTAMP_FORMAT,
}

/** The seeds a code theme ships for a variant, or the defaults when unknown. */
export function getCodevalancheCodeThemeSeeds(
  codeThemeId: unknown,
  variant: CodevalancheThemeVariant,
): CodevalancheThemeSeeds {
  if (typeof codeThemeId !== "string") return DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT[variant]
  const row = lookupSeedRow(codeThemeId.trim().toLowerCase(), variant)
  return row ? expandSeedRow(row) : DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT[variant]
}

/**
 * The patch selecting a code theme applies: its colours always, plus whichever
 * of contrast / fonts / opaqueWindows that theme asserts. Everything else is the
 * user's and survives.
 */
export function getCodevalancheCodeThemeSeedPatch(
  codeThemeId: unknown,
  variant: CodevalancheThemeVariant,
): CodevalancheThemeSeedPatch {
  if (typeof codeThemeId !== "string") return {}
  const id = codeThemeId.trim().toLowerCase()
  const row = lookupSeedRow(id, variant)
  if (!row) return {}

  const seeds = expandSeedRow(row)
  const assertions = Object.prototype.hasOwnProperty.call(CODEVALANCHE_CODE_THEME_ASSERTIONS, id)
    ? CODEVALANCHE_CODE_THEME_ASSERTIONS[id]?.[variant]
    : undefined

  const patch: {
    accent: string
    surface: string
    ink: string
    semantic: CodevalancheThemeSemanticColors
    contrast?: number
    fonts?: Partial<CodevalancheThemeFonts>
    opaqueWindows?: boolean
  } = {
    accent: seeds.accent,
    surface: seeds.surface,
    ink: seeds.ink,
    semantic: seeds.semantic,
  }

  if (assertions?.contrast) patch.contrast = seeds.contrast
  if (assertions?.opaqueWindows) patch.opaqueWindows = seeds.opaqueWindows
  // Fonts belong to Typography and spacing. Palette selection never overwrites them.

  return patch
}

// ---------------------------------------------------------------------------
// FORGIVING normalization -- our own storage. Repairs, never refuses.
// ---------------------------------------------------------------------------

function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : null
}

/**
 * `NaN` and `Infinity` are `typeof "number"`, so the finite check is the guard
 * that matters: a NaN contrast that reaches derivation produces `NaN` inside a
 * colour-mix and paints an INVISIBLE surface, which reads as a rendering bug
 * rather than as bad data and costs an afternoon to trace back here.
 */
function normalizeContrast(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(100, Math.max(0, Math.round(value)))
}

/**
 * `""` collapses to `null`. A font stack is either a stack or absent; an empty
 * string is a third state that renders as "no font-family declared" in one place
 * and as `font-family: ;` in another, so it is never allowed to exist.
 */
function normalizeFontSelection(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

function isCodevalancheTimestampFormat(value: unknown): value is CodevalancheTimestampFormat {
  return typeof value === "string" && (CODEVALANCHE_TIMESTAMP_FORMATS as readonly string[]).includes(value)
}

function normalizeCodevalancheTimestampFormat(value: unknown): CodevalancheTimestampFormat {
  return isCodevalancheTimestampFormat(value) ? value : DEFAULT_CODEVALANCHE_TIMESTAMP_FORMAT
}

function normalizeCodevalancheThemeFonts(value: unknown): CodevalancheThemeFonts {
  const fonts = isRecord(value) ? value : {}
  return {
    ui: normalizeFontSelection(readOwn(fonts, "ui")),
    code: normalizeFontSelection(readOwn(fonts, "code")),
  }
}

function normalizeCodevalancheThemeSemanticColors(
  value: unknown,
  fallback: CodevalancheThemeSemanticColors,
): CodevalancheThemeSemanticColors {
  const semantic = isRecord(value) ? value : {}
  return {
    diffAdded: normalizeHexColor(readOwn(semantic, "diffAdded")) ?? fallback.diffAdded,
    diffRemoved: normalizeHexColor(readOwn(semantic, "diffRemoved")) ?? fallback.diffRemoved,
    skill: normalizeHexColor(readOwn(semantic, "skill")) ?? fallback.skill,
  }
}

/** Total: any input at all yields a complete, renderable seed set. */
export function normalizeCodevalancheThemeSeeds(
  value: unknown,
  variant: CodevalancheThemeVariant,
): CodevalancheThemeSeeds {
  const fallback = DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT[variant]
  const seeds = isRecord(value) ? value : {}
  const opaqueWindows = readOwn(seeds, "opaqueWindows")

  return {
    accent: normalizeHexColor(readOwn(seeds, "accent")) ?? fallback.accent,
    surface: normalizeHexColor(readOwn(seeds, "surface")) ?? fallback.surface,
    ink: normalizeHexColor(readOwn(seeds, "ink")) ?? fallback.ink,
    contrast: normalizeContrast(readOwn(seeds, "contrast"), fallback.contrast),
    fonts: normalizeCodevalancheThemeFonts(readOwn(seeds, "fonts")),
    semantic: normalizeCodevalancheThemeSemanticColors(readOwn(seeds, "semantic"), fallback.semantic),
    opaqueWindows: typeof opaqueWindows === "boolean" ? opaqueWindows : fallback.opaqueWindows,
  }
}

/**
 * The forgiving door. NEVER throws, ALWAYS returns a usable state.
 *
 * Total by construction rather than by a blanket try/catch: every read is
 * bounded, nothing recurses, and no operation in this path can throw. A
 * swallow-everything wrapper would give the same signature while hiding the day
 * a real bug starts silently resetting people's themes.
 */
function normalizeCodevalancheInterfaceFont(value: string | null): string | null {
  if (value === null) return null
  return ["Inter", "Segoe UI", "system-ui"].find((font) => font.toLowerCase() === value.toLowerCase()) ?? null
}

function normalizeCodevalancheTextScale(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(90, Math.min(150, Math.round(value))) : 100
}

export function normalizeCodevalancheThemeState(value: unknown): CodevalancheThemeState {
  const state = isRecord(value) ? value : {}
  const seeds = isRecord(readOwn(state, "seeds")) ? (readOwn(state, "seeds") as Record<string, unknown>) : {}
  const codeThemeIds = isRecord(readOwn(state, "codeThemeIds"))
    ? (readOwn(state, "codeThemeIds") as Record<string, unknown>)
    : {}
  const preference = readOwn(state, "preference")
  const systemUiFont = readOwn(state, "systemUiFont")
  const uiDensity = readOwn(state, "uiDensity")
  const chatFontSizePx = readOwn(state, "chatFontSizePx")
  const terminalFontSizePx = readOwn(state, "terminalFontSizePx")
  const terminalFontFamily = readOwn(state, "terminalFontFamily")
  const nativeFontSmoothing = readOwn(state, "nativeFontSmoothing")
  const timestampFormat = readOwn(state, "timestampFormat")

  const normalizedSeeds = (variant: CodevalancheThemeVariant): CodevalancheThemeSeeds => {
    const savedId = readOwn(codeThemeIds, variant)
    const savedSeeds = isRetiredCodevalancheCodeThemeId(savedId)
      ? DEFAULT_CODEVALANCHE_THEME_STATE.seeds[variant]
      : normalizeCodevalancheThemeSeeds(readOwn(seeds, variant), variant)
    const base = { ...savedSeeds, fonts: { ...savedSeeds.fonts, ui: normalizeCodevalancheInterfaceFont(savedSeeds.fonts.ui) } }
    const legacyCodeFont = normalizeFontSelection(normalizeCodevalancheTerminalFontFamily(terminalFontFamily))
    return legacyCodeFont && base.fonts.code === null
      ? { ...base, fonts: { ...base.fonts, code: legacyCodeFont } }
      : base
  }
  return {
    seeds: { light: normalizedSeeds("light"), dark: normalizedSeeds("dark") },
    codeThemeIds: {
      light: normalizeCodevalancheCodeThemeId(readOwn(codeThemeIds, "light"), "light"),
      dark: normalizeCodevalancheCodeThemeId(readOwn(codeThemeIds, "dark"), "dark"),
    },
    preference: isCodevalancheThemePreference(preference)
      ? preference
      : DEFAULT_CODEVALANCHE_THEME_STATE.preference,
    systemUiFont:
      typeof systemUiFont === "boolean" ? systemUiFont : DEFAULT_CODEVALANCHE_THEME_STATE.systemUiFont,
    uiDensity: normalizeCodevalancheUiDensity(uiDensity),
    textScalePercent: normalizeCodevalancheTextScale(readOwn(state, "textScalePercent")),
    reduceMotion: readOwn(state, "reduceMotion") === true,
    chatFontSizePx: clampChatFontSizePx(
      typeof chatFontSizePx === "number" ? chatFontSizePx : DEFAULT_CODEVALANCHE_THEME_STATE.chatFontSizePx,
    ),
    terminalFontSizePx: clampTerminalFontSizePx(
      typeof terminalFontSizePx === "number"
        ? terminalFontSizePx
        : DEFAULT_CODEVALANCHE_THEME_STATE.terminalFontSizePx,
    ),
    terminalFontFamily: "",
    nativeFontSmoothing: nativeFontSmoothing === true,
    timestampFormat: normalizeCodevalancheTimestampFormat(timestampFormat),
  }
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/**
 * Read the persisted state.
 *
 * MIGRATION: `lib/theme-provider.tsx` already writes a BARE preference string
 * ("light" / "dark" / "system") under this same key. Those users chose that, so a
 * bare string is upgraded into a full state with their preference intact instead
 * of being discarded as unparseable JSON.
 *
 * A corrupt value yields the defaults and never a half-applied theme: the parse
 * either produces a complete state or none at all, because a state assembled from
 * whichever fields happened to survive is a theme nobody chose.
 */
/**
 * The six colours (accent, surface, ink, added, removed, skill) of packs as
 * earlier builds shipped them, as fingerprints of `studioSeedSignature`.
 *
 * A stored appearance state carries the seed VALUES, not a reference to the
 * catalog, so changing a pack's colours moves nobody who has already launched
 * the app once. The owner's decision was that the PACK changes, not that
 * everyone's chosen colours change, so the migration tells the two apart: the
 * variant's pack id matches AND all six colours equal one of these tuples
 * exactly. Touch any of them in the Appearance panel and the tuple stops
 * matching, so only a user who never edited the pack moves. Contrast, fonts and
 * the window material are not compared and not replaced.
 */
const PREVIOUS_STUDIO_PALETTES: Readonly<Record<string, Readonly<Record<CodevalancheThemeVariant, readonly string[]>>>> = {
  codevalanche: { light: ["f6b9a403", "4577e48b"], dark: ["a0619b4b", "0f237820"] },
  terracotta: { light: ["9c25068f"], dark: ["6d6766db"] },
  cobalt: { light: ["52ba0e14"], dark: ["5369d00c"] },
  indigo: { light: ["ed79d2bf"], dark: ["40aa8a8c"] },
  slate: { light: ["733c5030"], dark: ["a7ac5223"] },
  ruby: { light: ["21027a4d"], dark: ["ac9e4d27"] },
  onyx: { light: ["6e4e38f4"], dark: ["840bc917"] },
}

export const STUDIO_PALETTE_REVISION = 1

export function studioSeedSignature(seeds: CodevalancheThemeSeeds): string {
  return [seeds.accent, seeds.surface, seeds.ink, seeds.semantic.diffAdded, seeds.semantic.diffRemoved, seeds.semantic.skill].join(" ")
}

/** Fingerprints of the colour tuples this pack and mode shipped with before (see PREVIOUS_STUDIO_PALETTES). */
export function previousStudioSeedSignatures(id: string, variant: CodevalancheThemeVariant): string[] {
  return [...(PREVIOUS_STUDIO_PALETTES[id]?.[variant] ?? [])]
}

/** Upgrade only an unedited colour tuple from this exact pack and mode. */
export function migrateRetiredDefaultCodevalancheSeeds(
  seeds: CodevalancheThemeSeeds,
  codeThemeId: string,
  variant: CodevalancheThemeVariant,
): CodevalancheThemeSeeds {
  if (!previousStudioSeedSignatures(codeThemeId, variant).includes(codevalancheLegacyFingerprint(studioSeedSignature(seeds)))) return seeds
  const current = getCodevalancheCodeThemeSeeds(codeThemeId, variant)
  return {
    ...seeds,
    accent: current.accent,
    surface: current.surface,
    ink: current.ink,
    semantic: current.semantic,
  }
}
export function parseStoredCodevalancheThemeState(
  rawValue: string | null | undefined,
): CodevalancheThemeState {
  return parseStoredCodevalancheThemeStateOrNull(rawValue) ?? DEFAULT_CODEVALANCHE_THEME_STATE
}

/**
 * The same read, answering `null` for bytes this store does not own.
 *
 * The total form above is what every caller wants — an unreadable preference is
 * the shipped default, not an error. The rename fallback in
 * `codevalancheRenamedWebStorage.ts` needs the other answer: it may promote a
 * PRE-RENAME value to the canonical key only once the owning store has said the
 * bytes are readable, and a parser that answers "defaults" for garbage would
 * migrate garbage.
 */
export function parseStoredCodevalancheThemeStateOrNull(
  rawValue: string | null | undefined,
): CodevalancheThemeState | null {
  if (typeof rawValue !== "string" || rawValue.length === 0) return null
  if (isCodevalancheThemePreference(rawValue)) {
    return { ...DEFAULT_CODEVALANCHE_THEME_STATE, preference: rawValue }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawValue)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
  const state = normalizeCodevalancheThemeState(parsed)
  if ("paletteRevision" in parsed && parsed.paletteRevision === STUDIO_PALETTE_REVISION) return state
  // The retired-default migration runs HERE and nowhere else: this is the one
  // seam where bytes written by an earlier build re-enter the app. Running it
  // inside the normalizer would also rewrite a state the user is editing right
  // now, which would fight anyone deliberately typing the old blue back in.
  return {
    ...state,
    seeds: {
      light: migrateRetiredDefaultCodevalancheSeeds(state.seeds.light, state.codeThemeIds.light, "light"),
      dark: migrateRetiredDefaultCodevalancheSeeds(state.seeds.dark, state.codeThemeIds.dark, "dark"),
    },
  }
}

export function serializeCodevalancheThemeState(state: CodevalancheThemeState): string {
  return JSON.stringify({ ...state, paletteRevision: STUDIO_PALETTE_REVISION })
}

// ---------------------------------------------------------------------------
// Mutators. Every one returns a NEW state and normalizes the result, so no
// caller can install seeds the rest of the app would then have to defend against.
// ---------------------------------------------------------------------------

function mergeSeedPatch(current: CodevalancheThemeSeeds, patch: CodevalancheThemeSeedPatch): unknown {
  return {
    ...current,
    ...patch,
    fonts: patch.fonts ? { ...current.fonts, ...patch.fonts } : current.fonts,
    semantic: patch.semantic ? { ...current.semantic, ...patch.semantic } : current.semantic,
  }
}

export function updateCodevalancheThemeSeeds(
  state: CodevalancheThemeState,
  variant: CodevalancheThemeVariant,
  patch: CodevalancheThemeSeedPatch,
): CodevalancheThemeState {
  const next = normalizeCodevalancheThemeSeeds(mergeSeedPatch(state.seeds[variant], patch), variant)
  return { ...state, seeds: withVariant(state.seeds, variant, next) }
}

export function setCodevalancheThemeFonts(
  state: CodevalancheThemeState,
  variant: CodevalancheThemeVariant,
  patch: Partial<CodevalancheThemeFonts>,
): CodevalancheThemeState {
  return updateCodevalancheThemeSeeds(state, variant, { fonts: patch })
}

export function setCodevalancheThemeCodeThemeId(
  state: CodevalancheThemeState,
  variant: CodevalancheThemeVariant,
  codeThemeId: unknown,
): CodevalancheThemeState {
  const normalized = normalizeCodevalancheCodeThemeId(
    codeThemeId,
    variant,
    state.codeThemeIds[variant],
  )
  const next = normalizeCodevalancheThemeSeeds(
    mergeSeedPatch(state.seeds[variant], getCodevalancheCodeThemeSeedPatch(normalized, variant)),
    variant,
  )
  return {
    ...state,
    seeds: withVariant(state.seeds, variant, next),
    codeThemeIds: withVariant(state.codeThemeIds, variant, normalized),
  }
}

export function setCodevalancheThemePreference(
  state: CodevalancheThemeState,
  preference: unknown,
): CodevalancheThemeState {
  return {
    ...state,
    preference: isCodevalancheThemePreference(preference) ? preference : state.preference,
  }
}

export function setCodevalancheSystemUiFont(
  state: CodevalancheThemeState,
  systemUiFont: boolean,
): CodevalancheThemeState {
  return { ...state, systemUiFont: systemUiFont === true }
}

export function setCodevalancheUiDensity(
  state: CodevalancheThemeState,
  uiDensity: unknown,
): CodevalancheThemeState {
  return { ...state, uiDensity: normalizeCodevalancheUiDensity(uiDensity, state.uiDensity) }
}

export function setCodevalancheChatFontSize(
  state: CodevalancheThemeState,
  chatFontSizePx: unknown,
): CodevalancheThemeState {
  return {
    ...state,
    chatFontSizePx: clampChatFontSizePx(
      typeof chatFontSizePx === "number" ? chatFontSizePx : state.chatFontSizePx,
    ),
  }
}

export function setCodevalancheTerminalFontSize(
  state: CodevalancheThemeState,
  terminalFontSizePx: unknown,
): CodevalancheThemeState {
  return {
    ...state,
    terminalFontSizePx: clampTerminalFontSizePx(
      typeof terminalFontSizePx === "number" ? terminalFontSizePx : state.terminalFontSizePx,
    ),
  }
}

export function setCodevalancheTerminalFontFamily(
  state: CodevalancheThemeState,
  terminalFontFamily: unknown,
): CodevalancheThemeState {
  const code = normalizeFontSelection(normalizeCodevalancheTerminalFontFamily(terminalFontFamily))
  return { ...state, terminalFontFamily: "", seeds: { light: { ...state.seeds.light, fonts: { ...state.seeds.light.fonts, code } }, dark: { ...state.seeds.dark, fonts: { ...state.seeds.dark.fonts, code } } } }
}

export function setCodevalancheNativeFontSmoothing(
  state: CodevalancheThemeState,
  nativeFontSmoothing: boolean,
): CodevalancheThemeState {
  return { ...state, nativeFontSmoothing: nativeFontSmoothing === true }
}

export function setCodevalancheTimestampFormat(
  state: CodevalancheThemeState,
  timestampFormat: unknown,
): CodevalancheThemeState {
  return { ...state, timestampFormat: normalizeCodevalancheTimestampFormat(timestampFormat) }
}

/**
 * The "Typography and spacing" group reset the Appearance panel offers.
 *
 * Narrower than `resetCodevalancheAppearancePreferences` on purpose: it leaves
 * `timestampFormat` alone because the clock is owned by Settings > Language
 * and only PROJECTED into this store, and a reset button under "Typography"
 * that quietly re-set the clock would be the exact trust defect the per-pack
 * reset was written to avoid. It DOES cover the system-font toggle, which sits
 * in that group. Both packs stay byte-identical.
 */
export function resetCodevalancheTypographyAndSpacing(state: CodevalancheThemeState): CodevalancheThemeState {
  return {
    ...state,
    seeds: {
      light: { ...state.seeds.light, fonts: { ui: null, code: null } },
      dark: { ...state.seeds.dark, fonts: { ui: null, code: null } },
    },
    systemUiFont: DEFAULT_CODEVALANCHE_THEME_STATE.systemUiFont,
    textScalePercent: 100,
    uiDensity: DEFAULT_CODEVALANCHE_UI_DENSITY,
    chatFontSizePx: DEFAULT_CODEVALANCHE_THEME_STATE.chatFontSizePx,
    terminalFontSizePx: DEFAULT_CODEVALANCHE_THEME_STATE.terminalFontSizePx,
    terminalFontFamily: DEFAULT_CODEVALANCHE_THEME_STATE.terminalFontFamily,
    nativeFontSmoothing: DEFAULT_CODEVALANCHE_THEME_STATE.nativeFontSmoothing,
  }
}

/** Reset global typography/spacing only; theme packs remain byte-identical. */
export function resetCodevalancheAppearancePreferences(state: CodevalancheThemeState): CodevalancheThemeState {
  return {
    ...state,
    reduceMotion: false,
    textScalePercent: 100,
    uiDensity: DEFAULT_CODEVALANCHE_UI_DENSITY,
    chatFontSizePx: DEFAULT_CODEVALANCHE_THEME_STATE.chatFontSizePx,
    terminalFontSizePx: DEFAULT_CODEVALANCHE_THEME_STATE.terminalFontSizePx,
    terminalFontFamily: "",
    nativeFontSmoothing: false,
    timestampFormat: DEFAULT_CODEVALANCHE_TIMESTAMP_FORMAT,
  }
}

/**
 * Reset ONE variant. The other variant and the mode preference survive
 * byte-identical: a user resetting their dark theme did not ask to lose the light
 * theme they spent an hour on, and "Reset" that quietly resets more than the
 * thing it is next to is a trust defect, not a convenience.
 */
export function resetCodevalancheThemeVariant(
  state: CodevalancheThemeState,
  variant: CodevalancheThemeVariant,
): CodevalancheThemeState {
  return {
    ...state,
    seeds: withVariant(state.seeds, variant, { ...getCodevalancheCodeThemeSeeds(state.codeThemeIds[variant], variant), fonts: state.seeds[variant].fonts }),
  }
}

// ---------------------------------------------------------------------------
// Projection and equality
// ---------------------------------------------------------------------------

export function resolveCodevalancheThemePack(
  state: CodevalancheThemeState,
  variant: CodevalancheThemeVariant,
): CodevalancheThemePack {
  return {
    codeThemeId: normalizeCodevalancheCodeThemeId(state.codeThemeIds[variant], variant),
    seeds: normalizeCodevalancheThemeSeeds(state.seeds[variant], variant),
  }
}

export function defaultCodevalancheThemePack(variant: CodevalancheThemeVariant): CodevalancheThemePack {
  return {
    codeThemeId: DEFAULT_CODEVALANCHE_CODE_THEME_ID,
    seeds: DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT[variant],
  }
}

/**
 * Field-by-field, not `JSON.stringify` comparison.
 *
 * Stringify equality is key-ORDER equality: two packs holding identical values
 * would compare unequal because one came off `JSON.parse` and the other off a
 * literal. A settings screen driven by that shows "Modified" on a theme the user
 * never touched, which teaches them to ignore the badge.
 */
export function areCodevalancheThemeSeedsEqual(
  left: CodevalancheThemeSeeds,
  right: CodevalancheThemeSeeds,
): boolean {
  return (
    left.accent === right.accent &&
    left.surface === right.surface &&
    left.ink === right.ink &&
    left.contrast === right.contrast &&
    left.fonts.ui === right.fonts.ui &&
    left.fonts.code === right.fonts.code &&
    left.semantic.diffAdded === right.semantic.diffAdded &&
    left.semantic.diffRemoved === right.semantic.diffRemoved &&
    left.semantic.skill === right.semantic.skill &&
    left.opaqueWindows === right.opaqueWindows
  )
}

export function areCodevalancheThemePacksEqual(
  left: CodevalancheThemePack,
  right: CodevalancheThemePack,
): boolean {
  return left.codeThemeId === right.codeThemeId && areCodevalancheThemeSeedsEqual(left.seeds, right.seeds)
}

/**
 * Exactly "Reset would change something". Defining Modified as anything else --
 * "differs from the selected code theme's seeds", say -- puts a badge next to a
 * button that then does nothing.
 */
export function isCodevalancheThemeVariantModified(
  state: CodevalancheThemeState,
  variant: CodevalancheThemeVariant,
): boolean {
  return !areCodevalancheThemePacksEqual(
    resolveCodevalancheThemePack(state, variant),
    { codeThemeId: state.codeThemeIds[variant], seeds: { ...getCodevalancheCodeThemeSeeds(state.codeThemeIds[variant], variant), fonts: state.seeds[variant].fonts } },
  )
}
