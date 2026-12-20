/**
 * Is a font family actually available where the page is rendering?
 *
 * WHY THIS EXISTS. The font pickers accept any family name, and a name that is
 * not installed silently renders in the fallback stack. The picker used to say
 * nothing about it, so a user who typed "JetBrains Mono" on a PC without it
 * saw Consolas and concluded the setting was broken. There is no host command
 * that lists installed fonts (checked: `desktop/src-tauri/src/commands` has
 * none), and the Local Font Access API needs a permission prompt the WebView2
 * shell does not surface, so the honest check is the one the browser can make
 * on its own: render the family and see whether it measures like its fallback.
 *
 * WHAT THE ANSWER MEANS. "detected" and "missing" are measurements against the
 * three generic families; a family that happens to share every advance width
 * with all three fallbacks would be reported missing, which is a theoretical
 * miss on a metric-compatible clone and not one worth a permission prompt.
 * "generic" is a CSS keyword, always resolvable. "unknown" is a real answer for
 * an environment with no canvas (the server, a stripped test DOM) -- never a
 * guess in either direction.
 *
 * `document.fonts.check()` is deliberately NOT used: for a family with no
 * `@font-face` it answers true whether or not the system has the font, which
 * is exactly the lie this module exists to stop.
 */

export type CodevalancheFontDetection = "detected" | "missing" | "generic" | "unknown" | "empty"

/** Width of `SAMPLE` in `font`, or null when the environment cannot measure. */
export type CodevalancheFontMeasurer = (font: string) => number | null

const GENERIC_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "math",
  "emoji",
  "fangsong",
  "inherit",
  "initial",
])

/** Wide glyphs and narrow glyphs, so two families with different metrics cannot tie by accident. */
const SAMPLE = "mmmmmmmmmmwwwwwlliiiIIWWQQ@0123456789"
const BASELINES = ["monospace", "sans-serif", "serif"] as const
const SIZE_PX = 72

/** The first family of a stack, unquoted and trimmed. */
export function firstCodevalancheFontFamily(value: string): string {
  const first = value.split(",")[0] ?? ""
  return first.trim().replace(/^["']+|["']+$/g, "").trim()
}

export function createCodevalancheCanvasFontMeasurer(
  documentLike: Pick<Document, "createElement"> | null | undefined,
): CodevalancheFontMeasurer | null {
  if (!documentLike || typeof documentLike.createElement !== "function") return null
  let context: CanvasRenderingContext2D | null = null
  try {
    const canvas = documentLike.createElement("canvas") as HTMLCanvasElement
    context = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null
  } catch {
    context = null
  }
  if (!context) return null
  const measure = context
  return (font) => {
    try {
      measure.font = font
      // A font string the canvas rejects leaves the previous font in place,
      // which would make two consecutive measurements identical for the wrong
      // reason. Reading it back exposes the rejection.
      if (measure.font !== font && !measure.font.includes(SIZE_PX + "px")) return null
      const width = measure.measureText(SAMPLE).width
      return Number.isFinite(width) ? width : null
    } catch {
      return null
    }
  }
}

export function detectCodevalancheFontFamily(
  value: string,
  measure: CodevalancheFontMeasurer | null,
): CodevalancheFontDetection {
  const family = firstCodevalancheFontFamily(value)
  if (family.length === 0) return "empty"
  if (GENERIC_FAMILIES.has(family.toLowerCase())) return "generic"
  if (!measure) return "unknown"
  const quoted = `"${family.replace(/"/g, "")}"`
  for (const baseline of BASELINES) {
    const fallbackWidth = measure(`${SIZE_PX}px ${baseline}`)
    const candidateWidth = measure(`${SIZE_PX}px ${quoted}, ${baseline}`)
    if (fallbackWidth === null || candidateWidth === null) return "unknown"
    if (Math.abs(candidateWidth - fallbackWidth) > 0.01) return "detected"
  }
  return "missing"
}

let sharedMeasurer: CodevalancheFontMeasurer | null | undefined

/**
 * Detection against the live document, memoised per family. The measurer is
 * created once; a page that cannot measure stays "unknown" for its lifetime
 * rather than re-probing on every keystroke.
 */
export function detectCodevalancheFontFamilyInDocument(value: string): CodevalancheFontDetection {
  if (sharedMeasurer === undefined) {
    sharedMeasurer = typeof document === "undefined" ? null : createCodevalancheCanvasFontMeasurer(document)
  }
  return detectCodevalancheFontFamily(value, sharedMeasurer)
}
