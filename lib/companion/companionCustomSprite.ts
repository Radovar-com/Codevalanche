/**
 * Codevalanche Companion — bringing your own creature.
 *
 * THE SHEET LAYOUT, STATED ONCE, HERE.
 *
 *   - A PNG whose height is exactly six times its cell size.
 *   - Six ROWS, one per mood, top to bottom, ALWAYS in this order:
 *       idle, working, waiting, celebrate, worried, asleep
 *   - Between one and eight COLUMNS; each column is one animation frame, played
 *     left to right and looped.
 *   - The cell size is `height / 6` and must equal `width / columns`, and must
 *     be 16, 24 or 32 logical pixels. Square cells only.
 *   - Transparency is honoured; nothing is recoloured.
 *
 *   So a 96x96 PNG is six moods of four 16px frames. A 32x192 PNG is six moods
 *   of one 32px frame each — a perfectly good still companion.
 *
 * WHY THE SHEET LIVES IN SETTINGS AND NOT ON DISK. The pet has to render in the
 * composer, in the settings gallery, and immediately after an import, in a
 * renderer process that has no filesystem of its own. A bounded data URL in the
 * same settings file as the rest of the preference is one authority, one write
 * path, and one backup. The bound is the whole safety story, so it is enforced
 * here, at the only door: `COMPANION_CUSTOM_SPRITE_MAX_BYTES`.
 *
 * WHAT IS REFUSED, AND WHY. Anything that is not a `data:image/png;base64,`
 * URL: a remote URL would make the composer fetch from the network to draw a
 * decoration, and an SVG data URL would let an imported "sprite" carry script.
 * A PNG data URL is inert pixels.
 */

/** Six rows, one per mood, in this exact order. */
export const COMPANION_CUSTOM_SHEET_MOOD_ROWS = [
  "idle",
  "working",
  "waiting",
  "celebrate",
  "worried",
  "asleep",
] as const

const COMPANION_CUSTOM_SHEET_ALLOWED_CELL_SIZES: readonly number[] = [16, 24, 32]
const COMPANION_CUSTOM_SHEET_MAX_COLUMNS = 8
/** 64 KB of base64. A 128x192 pixel-art PNG is a few kilobytes; this is roomy. */
export const COMPANION_CUSTOM_SPRITE_MAX_BYTES = 64 * 1024
const PNG_DATA_URL_PREFIX = "data:image/png;base64,"

export type CompanionCustomSheetGeometry = {
  readonly cellSize: number
  readonly columns: number
  readonly rows: number
}

export type CompanionCustomSheetVerdict =
  | { readonly ok: true; readonly geometry: CompanionCustomSheetGeometry }
  | { readonly ok: false; readonly reason: CompanionCustomSheetRefusal }

type CompanionCustomSheetRefusal =
  | "not_png_data_url"
  | "too_large"
  | "bad_row_count"
  | "bad_cell_size"
  | "bad_column_count"
  | "not_square_cells"

/**
 * Geometry only. Pure, so the layout rules are testable without a canvas — the
 * component decodes the PNG and hands the two numbers here.
 */
export function inspectCompanionCustomSheetGeometry(input: {
  readonly width: number
  readonly height: number
}): CompanionCustomSheetVerdict {
  const rows = COMPANION_CUSTOM_SHEET_MOOD_ROWS.length
  if (!Number.isInteger(input.height) || input.height <= 0 || input.height % rows !== 0) {
    return { ok: false, reason: "bad_row_count" }
  }
  const cellSize = input.height / rows
  if (!COMPANION_CUSTOM_SHEET_ALLOWED_CELL_SIZES.includes(cellSize)) {
    return { ok: false, reason: "bad_cell_size" }
  }
  if (!Number.isInteger(input.width) || input.width <= 0 || input.width % cellSize !== 0) {
    return { ok: false, reason: "not_square_cells" }
  }
  const columns = input.width / cellSize
  if (columns < 1 || columns > COMPANION_CUSTOM_SHEET_MAX_COLUMNS) {
    return { ok: false, reason: "bad_column_count" }
  }
  return { ok: true, geometry: { cellSize, columns, rows } }
}

/** The stored string, checked at the door. Never trusts what it is handed. */
export function inspectCompanionCustomSpriteSource(source: unknown): CompanionCustomSheetVerdict | null {
  if (typeof source !== "string" || source.length === 0) return null
  if (!source.startsWith(PNG_DATA_URL_PREFIX)) return { ok: false, reason: "not_png_data_url" }
  if (source.length > COMPANION_CUSTOM_SPRITE_MAX_BYTES) return { ok: false, reason: "too_large" }
  const payload = source.slice(PNG_DATA_URL_PREFIX.length)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return { ok: false, reason: "not_png_data_url" }
  return { ok: true, geometry: { cellSize: 0, columns: 0, rows: COMPANION_CUSTOM_SHEET_MOOD_ROWS.length } }
}

/**
 * Normalizes a stored custom sprite, dropping anything that fails the door
 * checks. A settings file that somehow carries a remote URL, an SVG, or half a
 * megabyte of base64 loses the custom pet and keeps everything else.
 */
export function normalizeCompanionCustomSprite(source: unknown): string | null {
  const verdict = inspectCompanionCustomSpriteSource(source)
  return verdict && verdict.ok ? (source as string) : null
}

/**
 * Where in the sheet one frame of one mood lives, in CSS background-position
 * terms, once the sheet has been scaled so a cell is `renderedSize` CSS pixels.
 */
export function projectCompanionCustomSheetCell(input: {
  readonly geometry: CompanionCustomSheetGeometry
  readonly moodRow: number
  readonly frame: number
  readonly renderedSize: number
}): {
  readonly backgroundSize: string
  readonly backgroundPosition: string
} {
  const columns = Math.max(1, input.geometry.columns)
  const rows = Math.max(1, input.geometry.rows)
  const column = ((input.frame % columns) + columns) % columns
  const row = Math.min(rows - 1, Math.max(0, input.moodRow))
  return {
    backgroundSize: `${columns * input.renderedSize}px ${rows * input.renderedSize}px`,
    backgroundPosition: `-${column * input.renderedSize}px -${row * input.renderedSize}px`,
  }
}

export function companionCustomSheetMoodRow(mood: string): number {
  const index = (COMPANION_CUSTOM_SHEET_MOOD_ROWS as readonly string[]).indexOf(mood)
  return index < 0 ? 0 : index
}
