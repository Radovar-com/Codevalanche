/**
 * The Codevalanche typography scale.
 *
 * Before this module the platform text scale was twenty hardcoded px literals
 * on twenty utility classes in app/globals.css. There was no font-size setting,
 * because there was nothing for a setting to move.
 *
 * Here the scale is derived: one user-facing number, `chatFontSizePx`, plus a
 * ratio per role. The ratios are defined as `defaultPx / DEFAULT_CHAT_FONT_SIZE_PX`,
 * so resolving at the default reproduces each role's step of the owner's scale
 * exactly (see TYPOGRAPHY_ROLES). That equality is asserted in
 * tests/components/typography-scale.test.mts.
 *
 * TWO LEGIBILITY LIMITS are product invariants, not cosmetics:
 *
 *  1. The base size is bounded to [MIN, MAX]. A user must not be able to set a
 *     chat size that makes the app unreadable.
 *  2. No derived role may resolve below MIN_ROLE_FONT_SIZE_PX. Bounding only
 *     the base is not sufficient, because a role smaller than the body shrinks
 *     with it. The smallest step of the scale is 12px at the default, so the
 *     floor never binds there and only guards a shrunk or corrupted setting.
 *
 * WHERE THE LIMIT IS ENFORCED, and why it is enforced twice:
 *
 *  - `setChatFontSizePx` REFUSES an out-of-range value and returns a typed
 *    rejection. Silently clamping a value the user explicitly typed is a lie
 *    about what they set: the UI would show 8 and the app would render 12. A
 *    refusal is something the settings surface can explain.
 *  - `resolveTypographyScale` CLAMPS. It is a total function and it is the last
 *    thing between a stored number and the rendered UI. Persisted settings,
 *    older builds and hand-edited config files are all untrusted inputs, and
 *    the app must stay readable no matter what one of them contains. Throwing
 *    here would blank the UI, which is a worse failure than a clamped size.
 *
 * The terminal is a SEPARATE setting on purpose. An 11px terminal is normal --
 * it is a monospaced grid people deliberately make dense -- while an 11px chat
 * is not. The two settings share no state and no floor; `terminalFontSizePx`
 * never moves when `chatFontSizePx` moves.
 */

export interface TypographyRole {
  /** Stable role id used as the key of a resolved scale. */
  readonly id: string
  /** The CSS custom property this role drives. */
  readonly cssVar: string
  /** The utility class in app/globals.css that reads the custom property. */
  readonly cssClass: string
  /** The role's step of the scale. Resolving at the default must reproduce this. */
  readonly defaultPx: number
}

/** The single user-facing chat text size, in px, before any user change. */
export const DEFAULT_CHAT_FONT_SIZE_PX = 14

/**
 * Smallest chat size a user may choose. Chosen as the first step below the
 * default body size that still leaves every derived role at or above the role
 * floor for the roles people actually read prose in.
 */
export const MIN_CHAT_FONT_SIZE_PX = 12

/** Largest chat size a user may choose. */
export const MAX_CHAT_FONT_SIZE_PX = 24

/**
 * No derived role may resolve below this. The smallest role is 12px at the
 * default, so the floor never binds there and only bites when a user shrinks.
 */
export const MIN_ROLE_FONT_SIZE_PX = 9

/** The terminal's own size, independent of the chat size. */
export const DEFAULT_TERMINAL_FONT_SIZE_PX = 12

/** A dense monospaced grid stays legible well below the chat floor. */
export const MIN_TERMINAL_FONT_SIZE_PX = 9

export const MAX_TERMINAL_FONT_SIZE_PX = 24

/** CSS custom property carrying the chat size setting. */
export const CHAT_FONT_SIZE_CSS_VAR = "--chat-font-size-px"

/** CSS custom property carrying the terminal size setting. */
export const TERMINAL_FONT_SIZE_CSS_VAR = "--terminal-font-size-px"

/**
 * The platform typography roles.
 *
 * THE SCALE (owner, 16 Nov 2026) has five text sizes, each with one line
 * height: 12/18, 13/20, 14/22, 16/24, 18/26, plus ONE display size (24/32)
 * for the title of a first-run or welcome screen. The twenty role names stay,
 * because 1,300 call sites use them, but every role now resolves to one of
 * those steps: the names say what the text is for, the scale says how big it
 * is. Line heights live with the classes in app/globals.css.
 */
export const TYPOGRAPHY_ROLES: readonly TypographyRole[] = Object.freeze([
  { id: "kicker", cssVar: "--type-kicker", cssClass: "text-platform-kicker", defaultPx: 12 },
  { id: "micro", cssVar: "--type-micro", cssClass: "text-platform-micro", defaultPx: 12 },
  { id: "meta", cssVar: "--type-meta", cssClass: "text-platform-meta", defaultPx: 12 },
  { id: "caption", cssVar: "--type-caption", cssClass: "text-platform-caption", defaultPx: 12 },
  {
    id: "categoryBadge",
    cssVar: "--type-category-badge",
    cssClass: "platform-category-badge-text",
    defaultPx: 12,
  },
  { id: "menu", cssVar: "--type-menu", cssClass: "text-platform-menu", defaultPx: 13 },
  { id: "label", cssVar: "--type-label", cssClass: "text-platform-label", defaultPx: 13 },
  { id: "body", cssVar: "--type-body", cssClass: "text-platform-body", defaultPx: 14 },
  { id: "bodyMd", cssVar: "--type-body-md", cssClass: "text-platform-body-md", defaultPx: 14 },
  { id: "bodyLg", cssVar: "--type-body-lg", cssClass: "text-platform-body-lg", defaultPx: 16 },
  { id: "titleSm", cssVar: "--type-title-sm", cssClass: "text-platform-title-sm", defaultPx: 16 },
  { id: "h3", cssVar: "--type-h3", cssClass: "text-platform-h3", defaultPx: 18 },
  { id: "title", cssVar: "--type-title", cssClass: "text-platform-title", defaultPx: 18 },
  { id: "titleLg", cssVar: "--type-title-lg", cssClass: "text-platform-title-lg", defaultPx: 18 },
  { id: "h2", cssVar: "--type-h2", cssClass: "text-platform-h2", defaultPx: 24 },
  { id: "titleXl", cssVar: "--type-title-xl", cssClass: "text-platform-title-xl", defaultPx: 24 },
  { id: "h1", cssVar: "--type-h1", cssClass: "text-platform-h1", defaultPx: 24 },
  { id: "heroSm", cssVar: "--type-hero-sm", cssClass: "text-platform-hero-sm", defaultPx: 24 },
  { id: "display", cssVar: "--type-display", cssClass: "text-platform-display", defaultPx: 24 },
  { id: "hero", cssVar: "--type-hero", cssClass: "text-platform-hero", defaultPx: 24 },
])

/** One resolved pixel size per role id. */
export type ResolvedTypographyScale = Readonly<Record<string, number>>

type FontSizeRejectionReason = "not-a-number" | "below-minimum" | "above-maximum"

export type FontSizeSettingResult =
  | { readonly ok: true; readonly valuePx: number }
  | {
      readonly ok: false
      readonly reason: FontSizeRejectionReason
      readonly minPx: number
      readonly maxPx: number
    }

/** The ratio of a role to the base chat size. */
function typographyRoleRatio(role: TypographyRole): number {
  return role.defaultPx / DEFAULT_CHAT_FONT_SIZE_PX
}

/**
 * Round to the nearest half pixel. The scale contains a 12.5px role, so whole
 * pixels would not be value-preserving; half pixels also absorb the float error
 * of ratio arithmetic, which matters because the default must come out exact.
 */
function roundToHalfPx(value: number): number {
  return Math.round(value * 2) / 2
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CHAT_FONT_SIZE_PX
  return Math.min(max, Math.max(min, value))
}

/** Clamp a chat size into the legible range. Total: always returns a usable px. */
export function clampChatFontSizePx(valuePx: number): number {
  return clamp(valuePx, MIN_CHAT_FONT_SIZE_PX, MAX_CHAT_FONT_SIZE_PX)
}

/** Clamp a terminal size into its own legible range. */
export function clampTerminalFontSizePx(valuePx: number): number {
  if (!Number.isFinite(valuePx)) return DEFAULT_TERMINAL_FONT_SIZE_PX
  return Math.min(MAX_TERMINAL_FONT_SIZE_PX, Math.max(MIN_TERMINAL_FONT_SIZE_PX, valuePx))
}

function validate(valuePx: number, minPx: number, maxPx: number): FontSizeSettingResult {
  if (typeof valuePx !== "number" || !Number.isFinite(valuePx)) {
    return { ok: false, reason: "not-a-number", minPx, maxPx }
  }
  if (valuePx < minPx) return { ok: false, reason: "below-minimum", minPx, maxPx }
  if (valuePx > maxPx) return { ok: false, reason: "above-maximum", minPx, maxPx }
  return { ok: true, valuePx }
}

/**
 * Accept a chat size chosen by the user, or REFUSE it with a typed reason.
 * An out-of-range value is never applied and never stored.
 */
export function setChatFontSizePx(valuePx: number): FontSizeSettingResult {
  return validate(valuePx, MIN_CHAT_FONT_SIZE_PX, MAX_CHAT_FONT_SIZE_PX)
}

/** Accept a terminal size, or refuse it. Independent of the chat setting. */
export function setTerminalFontSizePx(valuePx: number): FontSizeSettingResult {
  return validate(valuePx, MIN_TERMINAL_FONT_SIZE_PX, MAX_TERMINAL_FONT_SIZE_PX)
}

/**
 * Resolve every typography role from a single chat size.
 *
 * Total by construction: the base is clamped, every role is floored, and every
 * role in TYPOGRAPHY_ROLES gets a value. At DEFAULT_CHAT_FONT_SIZE_PX the
 * result equals each role's `defaultPx` exactly.
 */
export function resolveTypographyScale(
  chatFontSizePx: number = DEFAULT_CHAT_FONT_SIZE_PX,
): ResolvedTypographyScale {
  const base = clampChatFontSizePx(chatFontSizePx)
  const scale: Record<string, number> = {}
  for (const role of TYPOGRAPHY_ROLES) {
    const scaled = roundToHalfPx(typographyRoleRatio(role) * base)
    scale[role.id] = Math.max(MIN_ROLE_FONT_SIZE_PX, scaled)
  }
  return Object.freeze(scale)
}

/**
 * The CSS custom properties to write for a given chat and terminal size.
 * Inline custom properties on documentElement outrank the :root rule in
 * app/globals.css, which is how a changed setting takes effect.
 */
export function typographyScaleToCssVars(
  chatFontSizePx: number = DEFAULT_CHAT_FONT_SIZE_PX,
  terminalFontSizePx: number = DEFAULT_TERMINAL_FONT_SIZE_PX,
): Readonly<Record<string, string>> {
  const scale = resolveTypographyScale(chatFontSizePx)
  const vars: Record<string, string> = {
    [CHAT_FONT_SIZE_CSS_VAR]: `${clampChatFontSizePx(chatFontSizePx)}px`,
    [TERMINAL_FONT_SIZE_CSS_VAR]: `${clampTerminalFontSizePx(terminalFontSizePx)}px`,
  }
  for (const role of TYPOGRAPHY_ROLES) {
    vars[role.cssVar] = `${scale[role.id]}px`
  }
  return Object.freeze(vars)
}

/** Apply resolved typography vars to a DOM element (normally documentElement). */
export function applyTypographyScale(
  target: { style: Pick<CSSStyleDeclaration, "setProperty"> },
  chatFontSizePx: number = DEFAULT_CHAT_FONT_SIZE_PX,
  terminalFontSizePx: number = DEFAULT_TERMINAL_FONT_SIZE_PX,
): void {
  for (const [name, value] of Object.entries(
    typographyScaleToCssVars(chatFontSizePx, terminalFontSizePx),
  )) {
    target.style.setProperty(name, value)
  }
}
