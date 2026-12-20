#!/usr/bin/env node
// UI library guard: new screens take their colors, elevation, layers and motion
// from the shared library (components/ui + app/styles/ui-tokens.css), never
// from one-off values. Owner rule, 2 Nov 2026: "everything new consumes our
// library; a missing piece is added to the library and to Vitrina first".
//
// It complements, not repeats, the existing checks:
//   - verify:shared-ui      native <button>/<input>/<select>/<textarea> and
//                           interactive Radix imports outside components/ui
//   - ui-scales test        rounded-[Npx] and spacing px literals
//   - screen-states guard   hand-made empty/loading states in Studio
//   - check:design-tokens   the same family as warnings only; this one blocks
//
// What it counts, per .tsx file under app/, components/ and lib/:
//   color-literal     #hex, rgb(), hsl(), oklch()... instead of a --cv-* token
//   palette-class     Tailwind palette colors (bg-red-500, text-white, border-zinc-200)
//   raw-elevation     shadow-sm/md/lg/xl/2xl or shadow-[...] without a var()
//   raw-layer         z-10, z-[60] instead of z-[var(--cv-layer-*)]
//   raw-motion        duration-200, delay-75, ease-in-out, duration-[180ms],
//                     transition-all
//   primitive-import  @radix-ui/*, sonner, cmdk, vaul, framer-motion, motion
//                     imported outside components/ui and lib/ui
//
// And the owner's ONE SCALE (16 Nov 2026, app/styles/ui-tokens.css): space
// 0/4/8/12/16/24/32, text 12/18 13/20 14/22 16/24 18/26 (+ display 24/32),
// weights 400/500/600, corners 6/10/14/pill, 1px strokes, icons 16 (20),
// controls 24/32/40. Per .tsx file, and per .css file under app/:
//   off-scale-space   p-5, gap-1.5, mt-10, px-[14px]... (steps 0 px 1 2 3 4 6 8,
//                     or a --cv-space-* / --cv-u value)
//   off-scale-text    text-[13px], leading-5, leading-tight, font-bold...
//                     (a text-platform-* role, leading-[calc(...)], 400/500/600)
//   off-scale-radius  rounded-[7px], rounded-[1.2rem] (rounded-md/-lg/-xl/-2xl
//                     and --cv-radius-* are the scale; rounded-full is the pill)
//   off-scale-size    h-7, h-9, size-3.5, min-h-11... in the icon and control
//                     range (icons size-[var(--cv-icon)], controls 6 / 8 / 10)
//   off-scale-stroke  border-2, border-[1.5px], ring widths by literal
//   off-scale-css     in app/**/*.css: a literal font-size, font-weight
//                     700+, unitless or px line-height, px radius, px spacing
//                     off the steps (tokens: --type-*, calc(var(--cv-u) * N),
//                     --cv-radius-*, --cv-space-*)
//
// It is a ratchet. scripts/ui-guard-baseline.json holds today's count for each
// file that already had some. A count may only go down: a new file must be
// clean, an old file may not get worse. When you clean a file, lower its entry
// with --tighten (the check fails until you do, so the baseline stays exact).
//
// Usage:
//   node scripts/ui-guard.mjs              check (exit 0 ok, 1 violations or stale baseline)
//   node scripts/ui-guard.mjs --tighten    lower baseline entries to today's counts (never raises)
//   node scripts/ui-guard.mjs --report     print every file's counts, worst first
//   node scripts/ui-guard.mjs --init       write the first baseline (refused when one exists)
//   node scripts/ui-guard.mjs --introduce  a rule the baseline has never counted enters with today's counts,
//                                          once (refused when every rule is already counted; older rules untouched)
//   node scripts/ui-guard.mjs --json       machine-readable result of the check

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { countIconBoundary, ICON_RULES } from "./ui-icon-guard.mjs"
import { fileURLToPath } from "node:url"

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(SCRIPT_DIR, "..")
export const BASELINE_PATH = path.join(SCRIPT_DIR, "ui-guard-baseline.json")
const ROOTS = ["app", "components", "lib", "web-remote"]
const SKIP_DIRS = new Set(["node_modules", ".next", "out", "dist", "build", "coverage", "__tests__", "__fixtures__"])

const PALETTE = "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose"
const COLOR_UTILITIES = "bg|text|border(?:-[xytrblse])?|ring|ring-offset|outline|divide|from|via|to|fill|stroke|accent|caret|decoration|placeholder|shadow"

/** Each rule counts matches in comment-free source. `library` says whether
 *  components/ui and lib/ui are checked too (the library must use tokens as
 *  well; only primitive imports belong there by definition). */
export const RULES = [
  {
    id: "color-literal",
    library: true,
    hint: "use a --cv-* color token (app/styles/ui-tokens.css)",
    patterns: [
      /(?<![\w&$-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/gu,
      /(?<![\w-])(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb)\(/gu,
    ],
  },
  {
    id: "palette-class",
    library: true,
    hint: "use bg-[var(--cv-surface)], text-[var(--cv-fg-muted)] and the other --cv-* tokens",
    patterns: [
      new RegExp(`(?<![\\w-])(?:[a-z0-9-]+:)*(?:${COLOR_UTILITIES})-(?:(?:${PALETTE})-(?:50|[1-9]00|950)|black|white)(?:\\/\\d{1,3})?(?![\\w-])`, "gu"),
    ],
  },
  {
    id: "raw-elevation",
    library: true,
    hint: "use shadow-[var(--cv-elevation-raised|floating|overlay)]",
    patterns: [
      /(?<![\w-])(?:[a-z0-9-]+:)*shadow-(?:sm|md|lg|xl|2xl|inner)(?![\w-])/gu,
      /(?<![\w-])(?:[a-z0-9-]+:)*shadow-\[(?![^\]]*var\()[^\]]+\]/gu,
    ],
  },
  {
    id: "raw-layer",
    library: true,
    hint: "use z-[var(--cv-layer-*)]",
    patterns: [
      /(?<![\w-])(?:[a-z0-9-]+:)*-?z-(?:[1-9]\d*|\[(?![^\]]*var\()[^\]]+\])(?![\w-])/gu,
    ],
  },
  {
    id: "raw-motion",
    library: true,
    hint: "use duration-[var(--cv-dur-*)] and ease-[var(--cv-ease-*)], or a library piece that already moves; never transition-all",
    patterns: [
      /(?<![\w-])(?:[a-z0-9-]+:)*(?:duration|delay)-(?:\d+|\[(?![^\]]*var\()[^\]]+\])(?![\w-])/gu,
      /(?<![\w-])(?:[a-z0-9-]+:)*ease-(?:linear|in|out|in-out|\[(?![^\]]*var\()[^\]]+\])(?![\w-])/gu,
      /(?<![\w-])(?:[a-z0-9-]+:)*transition-all(?![\w-])/gu,
    ],
  },
  {
    id: "primitive-import",
    library: false,
    hint: "import the components/ui piece; if it is missing, add it to the library and to Vitrina first",
    patterns: [
      /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](?:@radix-ui\/[^"']+|sonner|cmdk|vaul|framer-motion|motion(?:\/[^"']*)?)["']/gmu,
    ],
  },
  // Owner's UI taste (AGENTS.md): no disabled controls; a control that cannot act now is hidden. Tipar 13 moved
  // this rule from text into the guard: a JSX `disabled` attribute outside the library counts (`disabled={false}`
  // does not). The library keeps `disabled` as an API for its own pieces.
  {
    id: "disabled-control",
    library: false,
    hint: "hide a control that cannot act now instead of disabling it (owner rule: no disabled controls)",
    patterns: [
      /(?<=[\s{(])disabled(?=\s*=\s*\{(?!\s*false\s*\})|\s*\/?>|\s+[A-Za-z][\w:-]*\s*(?:=|\/?>))/gu,
    ],
  },
  // ---- The owner's one scale (16 Nov 2026) --------------------------------
  {
    id: "off-scale-space",
    library: true,
    hint: "spacing is 0 4 8 12 16 24 32: steps 0 px 1 2 3 4 6 8, or gap-[var(--cv-space-N)] / [calc(var(--cv-u)*N)]",
    count: (text) => countUtilities(text, SPACE_UTILITY, (value) => !isScaleSpace(value)),
  },
  {
    id: "off-scale-text",
    library: true,
    hint: "text is a text-platform-* role (12/18 13/20 14/22 16/24 18/26, display 24/32) at weight 400/500/600; a line height is leading-[calc(N/M)] or the role's own",
    patterns: [
      /(?<![\w-])(?:[a-z0-9-]+:)*text-\[\d+(?:\.\d+)?(?:px|rem|em)\](?![\w-])/gu,
      /(?<![\w-])(?:[a-z0-9-]+:)*leading-(?:\d+(?:\.\d+)?|tight|snug|normal|relaxed|loose|\[\d+(?:\.\d+)?(?:px|rem|em)?\])(?![\w.-])/gu,
      /(?<![\w-])(?:[a-z0-9-]+:)*font-(?:thin|extralight|light|bold|extrabold|black|\[\d+\])(?![\w-])/gu,
    ],
    // Exact ratios of the scale are fine as a literal: 1 (a one-line mark), 1.5 (18 on 12).
    allow: /leading-\[(?:1|1\.5)\]$/u,
  },
  {
    id: "off-scale-radius",
    library: true,
    hint: "corners are 6 / 10 / 14 / pill: rounded-[var(--cv-radius-control|panel|surface)], rounded-md/-xl/-2xl or rounded-full (a % corner is a drawing's own shape)",
    patterns: [
      /(?<![\w-])(?:[a-z0-9-]+:)*rounded(?:-(?:[trblse]|[tb][lr]|[se][se]))?-\[(?![^\]]*(?:var\(|inherit|%))[^\]]+\](?![\w-])/gu,
    ],
  },
  {
    id: "off-scale-size",
    library: true,
    hint: "icons are size-[var(--cv-icon)] (16) or size-[var(--cv-icon-lg)] (20); controls are 24 / 32 / 40 high: h-6 h-8 h-10 or h-[var(--cv-control-sm|md|lg)]",
    patterns: [
      // A square in the icon range that is not 16 or 20, and a control height that is not 24 / 32 / 40.
      // (A lone h-3 is a bar or a track, a drawing; it is not measured here.)
      /(?<![\w-])(?:[a-z0-9-]+:)*size-(?:2\.5|3|3\.5|4\.5|7|9|11)(?![\w.\]/-])/gu,
      /(?<![\w-])h-(2\.5|3|3\.5|4\.5|7|9|11) w-\1(?![\w.\]/-])/gu,
      /(?<![\w-])(?:[a-z0-9-]+:)*(?:h|min-h)-(?:7|9|11)(?![\w.\]/-])/gu,
      /(?<![\w-])(?:[a-z0-9-]+:)*(?:size|h|min-h)-\[(?:1[0-57-9]|2[1-35-9]|3[013-9]|4[1-8])(?:\.\d+)?px\](?![\w-])/gu,
    ],
  },
  {
    id: "off-scale-stroke",
    library: true,
    hint: "a stroke is 1px: border, border-[length:var(--cv-size-*)]; a spinner's ring is the Spinner piece",
    patterns: [
      /(?<![\w-])(?:[a-z0-9-]+:)*border(?:-[xytrblse])?-(?:2|4|8|\[(?:1\.5|2|3)px\])(?![\w.-])/gu,
    ],
  },
]

/** Measures the one scale does not own, file by file: drawings (a gauge, a caption glyph, typeset maths, a device
 *  bezel) and the native title bar. Reviewed by hand, each with its reason. The guard's own test holds the product
 *  to EXACTLY this list: any other off-scale measure fails, and so does an entry here that no longer counts. */
export const SCALE_DRAWINGS = Object.freeze([
  { file: "app/studio-presentation.css", rule: "off-scale-css", count: 2, why: "KaTeX sizes maths in em, relative to the words around it (1.08em inline, 1.15em on its own line)" },
  { file: "app/studio/_components/CodevalancheProfileActivityHeatmap.tsx", rule: "off-scale-size", count: 1, why: "the legend swatch repeats one 10 px cell of the activity heatmap, a chart" },
  { file: "app/studio/_components/CodevalancheStudioAndroidDevicePanel.tsx", rule: "off-scale-stroke", count: 1, why: "the 4 px frame is the bezel of the drawn phone, not the stroke of a surface" },
  { file: "app/studio/_components/CodevalancheStudioDesktopTitleBar.tsx", rule: "off-scale-size", count: 1, why: "the classic title bar is 36 px because the native shell reserves exactly that (TITLE_BAR_HEIGHT in Rust)" },
  { file: "app/studio/_components/CodevalancheSubscriptionRings.tsx", rule: "off-scale-size", count: 1, why: "the usage gauge is a 36 px drawing inside its 40 px button (owner, 14 Oct 2026: fine rings)" },
  { file: "app/studio/_components/CodevalancheWindowControls.tsx", rule: "off-scale-size", count: 3, why: "minimise, maximise and close are the 10 px caption glyphs Windows itself draws" },
])

// One spacing utility: optional variants, optional minus, the property, the value.
const SPACE_UTILITY = /(?<![\w-])(?:[a-z0-9\[\]&>_*.:()='-]+:)*-?(?:p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy]|inset(?:-[xy])?|scroll-[mp][xytrblse]?)-(\[[^\]]+\]|[a-z0-9./]+)(?![\w.\]/-])/gu
const SCALE_SPACE_STEPS = new Set(["0", "px", "1", "2", "3", "4", "6", "8", "auto", "full", "reverse"])
const SCALE_SPACE_PX = new Set([0, 1, 4, 8, 12, 16, 24, 32])

/** A spacing value is on the scale when it is one of the steps, a token, or a
 *  literal that equals a step. Percentages and fractions are layout, not space. */
export function isScaleSpace(value) {
  // A bare word that is not a number is not a measure at all (`my-model` in a file path, `p-foo` in a name).
  if (!value.startsWith("[")) return SCALE_SPACE_STEPS.has(value) || /^\d+\/\d+$/u.test(value) || !/^\d/u.test(value)
  const inner = value.slice(1, -1)
  if (/var\(|%|env\(|\b(?:auto|inherit)\b|\dlh\b|\d(?:vw|vh|dvh|svh|cq[whib])\b/u.test(inner)) return true
  const literal = /^-?(\d+(?:\.\d+)?)(px|rem)$/u.exec(inner)
  if (!literal) return false
  return SCALE_SPACE_PX.has(Number(literal[1]) * (literal[2] === "rem" ? 16 : 1))
}

function countUtilities(text, pattern, isOff) {
  let total = 0
  for (const match of text.matchAll(pattern)) {
    // `inset-0` and friends position a box; only the spacing kinds are measured for them when they carry a length.
    if (/(?:^|:)-?inset/u.test(match[0]) && !/\[(?!.*var\()-?\d+(?:\.\d+)?px\]/u.test(match[0]) ) continue
    if (isOff(match[1])) total += 1
  }
  return total
}

/** The scale in a stylesheet (app/ only: the tokens themselves live in app/styles and app/globals.css). */
const CSS_SCALE_PX = new Set([0, 1, 4, 8, 12, 16, 24, 32])
const CSS_SPACE_PROPERTY = /^(?:padding|margin|gap|row-gap|column-gap|inset)(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?$/u
export function countCss(source) {
  const text = source.replace(/\/\*[\s\S]*?\*\//gu, (match) => match.replace(/[^\n]/gu, " "))
  let total = 0
  for (const match of text.matchAll(/(?<![\w-])([a-z-]+)\s*:\s*([^;{}]+)[;}]/gu)) {
    const property = match[1], value = match[2].trim()
    if (property.startsWith("--")) continue
    if (property === "font-size") { if (/\d(?:px|rem|em)\b/u.test(value.replace(/var\([^()]*(?:\([^()]*\)[^()]*)*\)/gu, ""))) total += 1; continue }
    if (property === "font-weight") { if (/^(?:[1-3]00|[7-9]00|bold|bolder|lighter)$/u.test(value)) total += 1; continue }
    if (property === "line-height") { if (/^\d+(?:\.\d+)?(?:px|rem|em)?$/u.test(value) && value !== "1" && value !== "0") total += 1; continue }
    if (/^border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius$/u.test(property)) {
      for (const part of value.split(/[\s/]+/u)) if (/^\d+(?:\.\d+)?(?:px|rem)$/u.test(part) && Number.parseFloat(part) !== 0 && Number.parseFloat(part) < 999) total += 1
      continue
    }
    if (CSS_SPACE_PROPERTY.test(property) && !property.startsWith("inset")) {
      for (const part of value.split(/\s+/u)) {
        const literal = /^-?(\d+(?:\.\d+)?)(px|rem)$/u.exec(part)
        if (literal && !CSS_SCALE_PX.has(Number(literal[1]) * (literal[2] === "rem" ? 16 : 1))) total += 1
      }
    }
  }
  return total
}

const posix = (value) => value.split(path.sep).join("/")
export const isLibraryPath = (rel) => rel.startsWith("components/ui/") || rel.startsWith("lib/ui/")

function walk(dir, out) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue
    const absolute = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(absolute, out)
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/u.test(entry.name)) out.push(absolute)
    else if (entry.isFile() && entry.name.endsWith(".css")) out.push(absolute)
  }
}

export function listFiles(root = REPO_ROOT) {
  const out = []
  for (const dir of ROOTS) walk(path.join(root, dir), out)
  return out.map((file) => posix(path.relative(root, file))).sort()
}

/** Blanks comments (keeping line breaks) so a note about `#fff` or an old
 *  `transition-all` never counts. A `//` right after `:` is a URL, not a comment. */
export function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, (match) => match.replace(/[^\n]/gu, " "))
    .replace(/(^|[^:\\"'`])\/\/[^\n]*/gmu, (match, lead) => lead)
}

/** Where the scale's own numbers are written down: not measured against themselves. */
const isTokenSheet = (rel) => rel === "app/globals.css" || rel.startsWith("app/styles/") || rel === "app/design-tokens.css"

export function countSource(source, rel) {
  if (rel.endsWith(".css")) {
    const counts = countIconBoundary(source, rel)
    if (!rel.startsWith("app/") || isTokenSheet(rel)) return counts
    const total = countCss(source)
    return total > 0 ? { ...counts, "off-scale-css": total } : counts
  }
  const counts = countIconBoundary(source, rel)
  if (rel.startsWith("web-remote/") || !rel.endsWith(".tsx") || /\.(?:test|spec|stories)\.tsx$/u.test(rel)) return counts
  const text = stripComments(source)
  for (const rule of RULES) {
    if (!rule.library && isLibraryPath(rel)) continue
    let total = 0
    if (rule.count) total = rule.count(text)
    else for (const pattern of rule.patterns) total += (text.match(pattern) ?? []).filter((hit) => !rule.allow?.test(hit)).length
    if (total > 0) counts[rule.id] = total
  }
  return counts
}

export function measure(root = REPO_ROOT) {
  const result = {}
  for (const rel of listFiles(root)) {
    const counts = countSource(readFileSync(path.join(root, rel), "utf8"), rel)
    if (Object.keys(counts).length > 0) result[rel] = counts
  }
  return result
}

export function readBaseline(file = BASELINE_PATH) {
  if (!existsSync(file)) return null
  const parsed = JSON.parse(readFileSync(file, "utf8"))
  if (parsed.format !== "codevalanche-ui-guard/v1" || typeof parsed.files !== "object") throw new Error("ui-guard: unknown baseline format")
  return parsed
}

function baselineDocument(files) {
  const sorted = Object.fromEntries(Object.keys(files).sort().map((rel) => [rel, Object.fromEntries(Object.entries(files[rel]).sort())]))
  const totals = Object.fromEntries(Object.keys(ICON_RULES).map(rule => [rule, 0]))
  for (const counts of Object.values(sorted)) for (const [rule, n] of Object.entries(counts)) totals[rule] = (totals[rule] ?? 0) + n
  return {
    format: "codevalanche-ui-guard/v1",
    note: "Counts of one-off colors, elevation, layers, motion, primitive imports and off-scale measures per file. They may only go DOWN. "
      + "New files must be clean. Lower entries with: node scripts/ui-guard.mjs --tighten. Never raise them by hand.",
    totals: Object.fromEntries(Object.entries(totals).sort()),
    files: sorted,
  }
}

/** Compares today's counts with the baseline. `over` breaks the rule;
 *  `stale` means a file got cleaner and its entry must be lowered. */
export function compare(current, baseline) {
  const over = []
  const stale = []
  const allowed = baseline?.files ?? {}
  for (const [rel, counts] of Object.entries(current)) {
    for (const [rule, n] of Object.entries(counts)) {
      const limit = Object.hasOwn(ICON_RULES, rule) ? 0 : allowed[rel]?.[rule] ?? 0
      if (n > limit) over.push({ file: rel, rule, count: n, allowed: limit })
    }
  }
  for (const [rel, counts] of Object.entries(allowed)) {
    for (const [rule, limit] of Object.entries(counts)) {
      const n = current[rel]?.[rule] ?? 0
      if (n < limit) stale.push({ file: rel, rule, count: n, allowed: limit })
    }
  }
  return { over, stale }
}

export function tighten(current, baseline) {
  const files = {}
  for (const [rel, counts] of Object.entries(baseline.files)) {
    for (const [rule, limit] of Object.entries(counts)) {
      const n = Object.hasOwn(ICON_RULES, rule) ? 0 : Math.min(limit, current[rel]?.[rule] ?? 0)
      if (n > 0) (files[rel] ??= {})[rule] = n
    }
  }
  return baselineDocument(files)
}

/** A rule the baseline has never counted (no file lists it) enters with today's counts. Rules the baseline
 *  already counts keep their entries exactly, so this can never raise a limit that exists. */
export function introduce(current, baseline) {
  const known = new Set(Object.values(baseline.files).flatMap((counts) => Object.keys(counts)))
  const files = Object.fromEntries(Object.entries(baseline.files).map(([rel, counts]) => [rel, { ...counts }]))
  const introduced = new Set()
  for (const [rel, counts] of Object.entries(current)) {
    for (const [rule, n] of Object.entries(counts)) {
      if (Object.hasOwn(ICON_RULES, rule) || known.has(rule) || n <= 0) continue
      introduced.add(rule)
      ;(files[rel] ??= {})[rule] = n
    }
  }
  return { introduced: [...introduced].sort(), document: baselineDocument(files) }
}

function main(argv) {
  const current = measure()
  if (argv.includes("--init")) {
    if (existsSync(BASELINE_PATH)) {
      process.stderr.write("ui-guard: a baseline already exists; use --tighten to lower it. It is never regenerated upward.\n")
      return 1
    }
    writeFileSync(BASELINE_PATH, JSON.stringify(baselineDocument(current), null, 2) + "\n")
    process.stdout.write(`ui-guard: wrote ${path.relative(REPO_ROOT, BASELINE_PATH)} for ${Object.keys(current).length} files\n`)
    return 0
  }
  const baseline = readBaseline()
  if (!baseline) {
    process.stderr.write("ui-guard: no baseline. Run once with --init.\n")
    return 1
  }
  if (argv.includes("--report")) {
    const rows = Object.entries(current).map(([rel, counts]) => [rel, Object.values(counts).reduce((a, b) => a + b, 0), counts]).sort((a, b) => b[1] - a[1])
    for (const [rel, total, counts] of rows) process.stdout.write(`${String(total).padStart(5)}  ${rel}  ${JSON.stringify(counts)}\n`)
    return 0
  }
  if (argv.includes("--introduce")) {
    const { introduced, document } = introduce(current, baseline)
    if (introduced.length === 0) {
      process.stderr.write("ui-guard: every rule with a count today is already on the baseline; nothing to introduce.\n")
      return 1
    }
    writeFileSync(BASELINE_PATH, JSON.stringify(document, null, 2) + "\n")
    process.stdout.write(`ui-guard: introduced ${introduced.join(", ")} with today's counts (${Object.keys(document.files).length} files listed)\n`)
    return 0
  }
  if (argv.includes("--tighten")) {
    const next = tighten(current, baseline)
    writeFileSync(BASELINE_PATH, JSON.stringify(next, null, 2) + "\n")
    process.stdout.write(`ui-guard: baseline lowered to today's counts (${Object.keys(next.files).length} files still listed)\n`)
    return compare(current, next).over.length ? 1 : 0
  }
  const { over, stale } = compare(current, baseline)
  if (argv.includes("--json")) {
    process.stdout.write(JSON.stringify({ over, stale }, null, 2) + "\n")
    return over.length || stale.length ? 1 : 0
  }
  const hints = Object.fromEntries(RULES.map((rule) => [rule.id, rule.hint]))
  Object.assign(hints, ICON_RULES)
  hints["off-scale-css"] = "in CSS: font-size var(--type-*), line-height calc(var(--cv-u) * N), weight 400/500/600, radius var(--cv-radius-*), spacing 0 4 8 12 16 24 32"
  for (const item of over) {
    process.stdout.write(`${item.file} [${item.rule}] ${item.count} > ${item.allowed}: ${hints[item.rule]}\n`)
  }
  for (const item of stale) {
    process.stdout.write(`${item.file} [${item.rule}] now ${item.count}, baseline ${item.allowed}: good, now run node scripts/ui-guard.mjs --tighten\n`)
  }
  const files = Object.keys(baseline.files).length
  process.stdout.write(`UI library guard: ${over.length} new one-off value(s), ${stale.length} baseline entr${stale.length === 1 ? "y" : "ies"} to lower; ${files} older file(s) still on the baseline.\n`)
  return over.length || stale.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
