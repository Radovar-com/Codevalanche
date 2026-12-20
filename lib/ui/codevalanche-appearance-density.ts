import {
  DEFAULT_CODEVALANCHE_UI_DENSITY,
  normalizeCodevalancheUiDensity,
  type CodevalancheUiDensity,
} from "./theme-state.ts"

/**
 * Interface density: one persisted choice that the shell, chat and settings all
 * read through CSS variables, so a change applies everywhere at once.
 *
 * Everything is measured on Codevalanche's 4px grid. Comfortable is the geometry
 * the components were drawn on (a 32px row, a 48px composer). Compact and
 * spacious move the row by exactly one grid step (28px and 36px), and every
 * other length follows the row in proportion, so a dense list is still a list
 * of the same shape, only tighter.
 */
const GRID_PX = 4
const ROOT_PX = 16
const COMFORTABLE_ROW_STEPS = 8

/** Rows in grid steps: comfortable 8 (32px), one step either side. */
const ROW_STEPS_BY_DENSITY: Readonly<Record<CodevalancheUiDensity, number>> = {
  compact: COMFORTABLE_ROW_STEPS - 1,
  comfortable: COMFORTABLE_ROW_STEPS,
  spacious: COMFORTABLE_ROW_STEPS + 1,
}

/**
 * Comfortable lengths in grid steps, in the order the variables are published
 * (the static copy in app/globals.css is written in the same order). `null` is
 * the composer's one-line editor, written as a multiple of 3rem (48px) so the
 * stylesheet can keep it as one calc().
 */
const COMFORTABLE_STEPS: ReadonlyArray<readonly [string, number | null]> = [
  ["row-height", 8],
  ["row-padding-y", 1],
  ["row-gap", 2],
  ["settings-row-padding-y", 3],
  ["chat-gutter-x", 3],
  ["chat-gutter-x-lg", 5],
  ["chat-scroll-padding-x", 4],
  ["control-height", 8],
  ["control-gap", 2],
  ["composer-editor-min-height", null],
  ["composer-editor-padding-top", 3],
  ["composer-editor-padding-bottom", 2],
  ["composer-editor-padding-x", 3],
  ["composer-editor-padding-x-end", 2],
  ["composer-footer-padding", 2],
  ["composer-footer-padding-end", 2],
]

function rem(steps: number, scale: number): string {
  // Five decimals keeps the static copies in app/globals.css exact.
  return `${Number(((steps * GRID_PX * scale) / ROOT_PX).toFixed(5))}rem`
}

export function codevalancheDensityScale(
  density: CodevalancheUiDensity = DEFAULT_CODEVALANCHE_UI_DENSITY,
): number {
  return ROW_STEPS_BY_DENSITY[density] / COMFORTABLE_ROW_STEPS
}

export function codevalancheDensityCssVariables(
  density: unknown = DEFAULT_CODEVALANCHE_UI_DENSITY,
): Readonly<Record<string, string>> {
  const scale = codevalancheDensityScale(normalizeCodevalancheUiDensity(density))
  const variables: Record<string, string> = { "--codevalanche-density-scale": String(scale) }
  for (const [name, steps] of COMFORTABLE_STEPS) {
    variables[`--codevalanche-density-${name}`] = steps === null ? `calc(3rem * ${scale})` : rem(steps, scale)
  }
  return variables
}

export const CODEVALANCHE_DENSITY_CSS_VARIABLES = Object.freeze(
  Object.keys(codevalancheDensityCssVariables()),
)
