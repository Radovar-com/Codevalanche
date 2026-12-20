// Measures WCAG contrast on the RENDERED PIXELS of the installer screenshots
// taken by scripts/shoot-codevalanche-installer-preview.ps1.
//
// BRAND-SPEC-20260905 section 4 asks for the numbers, computed from the actual
// screenshot rather than from the token values, because a token that never
// reaches the control proves nothing.
//
// TWO KINDS OF SAMPLE, and the reason there are two. A TEXT pair is one
// rectangle: the most common colour in it is the surface and the colour furthest
// from it in relative luminance is the glyph. That heuristic is right for text
// and WRONG for a boundary, because a rectangle that straddles three fills
// reports the two extremes and silently drops whatever is in the middle - which
// is how the 2026-09-05 16:xx table reported "focus ring vs canvas 12.2:1" from
// a rectangle whose ring pixels were mint at 1.32:1 and never appeared in the
// output at all. A BOUNDARY pair is therefore TWO rectangles, each small enough
// to sit wholly inside one fill, and the ratio is between their dominant
// colours. Every border, ring and adjacent-surface row below is the second kind.
//
// WHAT THE SET HAS TO COVER, added 2026-09-05 after the second verdict. A table
// that prints "38 rows, no FAIL" while a rendered page carries a Windows-blue
// control is worse than no table: it is a clean bill of health for a page nobody
// looked at. Two pages were missing entirely - upstream's maintenance page (never
// photographed by this lane at all) and the uninstaller's app-data checkbox in its
// CHECKED state, which is the state that carried the system accent. Every
// INTERACTIVE control of every page this installer can show is sampled below, and
// a control with two states is sampled in both.
//
// Usage:
//   node scripts/measure-codevalanche-installer-contrast.mjs <shots dir>

import path from "node:path"
import { fileURLToPath } from "node:url"
import sharp from "sharp"

// Rectangles in the 2004x1623 screenshots the shoot script produces on this
// machine (a 3840x2160 display at 200%, i.e. 192 DPI) with the window at 918,220.
// A row is either [file, label, x, y, w, h] (a text pair) or
// [file, label, [x, y, w, h], [x, y, w, h]] (a boundary pair: A against B).
const SAMPLES = [
  // --- the brand half, built once on the outer dialog -----------------------
  ["01-ready.png", "wordmark on canvas", 135, 170, 500, 80],
  ["01-ready.png", "tagline on canvas", 120, 300, 600, 46],
  ["01-ready.png", "fact row on canvas", 167, 415, 400, 40],
  ["01-ready.png", "fact row icon on canvas", 118, 415, 34, 40],
  // --- the state band, ready ------------------------------------------------
  ["01-ready.png", "state line on canvas", 118, 1050, 420, 44],
  ["01-ready.png", "percentage on canvas", 1700, 1050, 186, 44],
  ["01-ready.png", "detail line on canvas", 118, 1168, 700, 36],
  ["01-ready.png", "progress frame vs canvas", [112, 1132, 2, 2], [100, 1132, 8, 8]],
  ["01-ready.png", "progress track vs its frame", [300, 1130, 8, 4], [112, 1132, 2, 2]],
  ["01-ready.png", "card edge vs canvas", [116, 1300, 2, 8], [104, 1300, 8, 8]],
  ["01-ready.png", "card fill vs card edge", [200, 1300, 8, 8], [116, 1300, 2, 8]],
  ["01-ready.png", "card label on card", 156, 1262, 300, 32],
  ["01-ready.png", "size value on card", 1256, 1310, 220, 46],
  ["01-ready.png", "path field edge vs card", [157, 1350, 2, 8], [140, 1350, 8, 8]],
  ["01-ready.png", "path field text on field", 170, 1320, 640, 60],
  ["01-ready.png", "Change chip edge vs card", [1000, 1350, 2, 8], [986, 1350, 8, 8]],
  ["01-ready.png", "Change chip label on chip", 1010, 1320, 150, 60],
  ["01-ready.png", "checkbox edge vs canvas", [116, 1520, 2, 4], [104, 1520, 8, 8]],
  ["01-ready.png", "checkbox check on its fill", 123, 1512, 24, 24],
  ["01-ready.png", "checkbox fill vs canvas", [130, 1520, 8, 8], [104, 1520, 8, 8]],
  ["01-ready.png", "launch label on canvas", 180, 1495, 640, 40],
  ["01-ready.png", "primary chip label on chip", 1600, 1500, 240, 46],
  ["01-ready.png", "primary chip vs canvas", [1570, 1500, 8, 8], [1530, 1500, 8, 8]],
  // --- installing -----------------------------------------------------------
  ["02-installing-3.png", "progress fill vs track", [200, 1130, 8, 4], [1500, 1130, 8, 4]],
  ["02-installing-3.png", "state line on canvas", 118, 1050, 420, 44],
  ["02-installing-3.png", "checkbox check on its fill", 123, 1512, 24, 24],
  // --- installed ------------------------------------------------------------
  ["03-installed.png", "state line on canvas", 118, 1050, 420, 44],
  ["03-installed.png", "path text on card", 170, 1320, 640, 60],
  ["03-installed.png", "checkbox check on its fill", 123, 1512, 24, 24],
  ["03-installed.png", "primary chip label on chip", 1600, 1500, 240, 46],
  // --- removal --------------------------------------------------------------
  ["04-remove.png", "state line on canvas", 118, 1050, 420, 44],
  ["04-remove.png", "detail line on canvas", 118, 1168, 700, 36],
  ["04-remove.png", "primary chip label on chip", 1600, 1500, 240, 46],
  // The app-data switch, in BOTH states. Unchecked it is a white box in a CV_LINE
  // ring; checked it is a CV_ACCENT fill with a white check - the same box the
  // installer's launch checkbox draws, and no longer a themed BS_AUTOCHECKBOX
  // painted in the Windows accent (#005FB8, 2.04:1 from the chip beside it).
  ["04-remove.png", "app-data box edge vs canvas", [116, 1520, 2, 4], [104, 1520, 8, 8]],
  ["04-remove.png", "app-data box fill vs its edge", [130, 1520, 8, 8], [116, 1520, 2, 4]],
  ["04-remove.png", "app-data label on canvas", 180, 1495, 640, 40],
  ["04b-remove-checked.png", "app-data box checked vs canvas", [130, 1520, 8, 8], [104, 1520, 8, 8]],
  ["04b-remove-checked.png", "app-data check on its fill", 123, 1512, 24, 24],
  // --- maintenance, the first page a returning user sees --------------------
  ["06-maintenance.png", "maintenance heading on canvas", 118, 1050, 500, 44],
  ["06-maintenance.png", "maintenance paragraph on canvas", 118, 1168, 900, 40],
  ["06-maintenance.png", "choice 1 mark (selected, focused) vs canvas", [122, 1252, 6, 6], [104, 1265, 8, 8]],
  ["06-maintenance.png", "choice 1 check on its fill", 123, 1257, 24, 24],
  ["06-maintenance.png", "choice 1 label on canvas", 180, 1248, 600, 40],
  ["06-maintenance.png", "choice 2 mark edge vs canvas", [116, 1370, 2, 8], [104, 1370, 8, 8]],
  ["06-maintenance.png", "choice 2 mark fill vs its edge", [130, 1370, 8, 8], [116, 1370, 2, 8]],
  ["06-maintenance.png", "choice 2 label on canvas", 180, 1352, 600, 40],
  ["06b-maintenance-second.png", "choice 2 mark (selected) vs canvas", [122, 1356, 6, 6], [104, 1370, 8, 8]],
  ["06b-maintenance-second.png", "choice 2 check on its fill", 123, 1362, 24, 24],
  ["06b-maintenance-second.png", "choice 1 mark edge (cleared) vs canvas", [116, 1265, 2, 8], [104, 1265, 8, 8]],
  // --- keyboard focus, measured ring by ring --------------------------------
  // 01t-focus-0 is the action button focused, 01t-focus-1 the path field,
  // 01t-focus-3 the launch checkbox.
  ["01t-focus-0.png", "chip focus ring vs canvas", [1550, 1518, 2, 6], [1542, 1518, 6, 6]],
  ["01t-focus-0.png", "chip focus inner ring vs chip", [1554, 1518, 2, 6], [1570, 1518, 8, 8]],
  ["01t-focus-1.png", "unfocused chip: no ring against the chip", [1550, 1518, 2, 6], [1570, 1518, 8, 8]],
  ["01t-focus-1.png", "path field focus ring vs card", [157, 1350, 2, 8], [140, 1350, 8, 8]],
  ["01t-focus-3.png", "checkbox focus ring vs canvas", [116, 1520, 2, 4], [104, 1520, 8, 8]],
]

const luminance = ([r, g, b]) => {
  const channel = (value) => {
    const v = value / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

export const contrastRatio = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const hex = ([r, g, b]) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`

async function histogram(file, [x, y, w, h]) {
  const { data, info } = await sharp(file)
    .extract({ left: x, top: y, width: w, height: h })
    .raw()
    .toBuffer({ resolveWithObject: true })
  const counts = new Map()
  for (let i = 0; i < data.length; i += info.channels) {
    const key = `${data[i]},${data[i + 1]},${data[i + 2]}`
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])
}

// A text pair: the surface is the most common colour, the ink the colour
// furthest from it in luminance that actually covers pixels.
async function sampleText(file, rect) {
  const sorted = await histogram(file, rect)
  const background = sorted[0][0].split(",").map(Number)
  const bgLum = luminance(background)
  let ink = background
  let best = 0
  for (const [key, count] of sorted) {
    // A glyph has to actually cover some pixels; a handful of antialiasing
    // outliers must not become "the text colour".
    if (count < 8) continue
    const rgb = key.split(",").map(Number)
    const distance = Math.abs(luminance(rgb) - bgLum)
    if (distance > best) {
      best = distance
      ink = rgb
    }
  }
  return { background, ink, ratio: contrastRatio(ink, background) }
}

// A boundary pair: the dominant colour of each of two rectangles, each of which
// sits wholly inside one fill, so nothing in between can be dropped.
async function samplePair(file, rectA, rectB) {
  const a = (await histogram(file, rectA))[0][0].split(",").map(Number)
  const b = (await histogram(file, rectB))[0][0].split(",").map(Number)
  return { background: b, ink: a, ratio: contrastRatio(a, b) }
}

// Counts pixels that look like the Windows 11 system accent (#005FB8 and the
// shades a themed control blends it into). A drawn control of ours can never
// produce them: every colour this UI paints is in the palette at the top of
// installer-ui.nsh, and none of them is a saturated blue.
async function systemAccentPixels(file) {
  const image = sharp(file)
  const meta = await image.metadata()
  // Only the STATE BAND is scanned. Above it live the hero and the title-bar icon,
  // which are brand artwork full of blues and purples; below it live every control
  // this UI draws, and none of them may be a saturated Windows blue. The band starts
  // at 52 percent of the window height on every page and at every scale measured.
  const top = Math.round(meta.height * 0.52)
  const { data, info } = await image
    .extract({ left: 0, top, width: meta.width, height: meta.height - top })
    .raw()
    .toBuffer({ resolveWithObject: true })
  // A RUN, never a pixel. ClearType renders dark text with subpixel fringes that are
  // literally the same colour as the system accent - #0c6cb7 and friends appear
  // along the edge of every glyph - and a per-pixel test reported two thousand
  // "system accent" pixels on a page whose controls are all ours. A themed control
  // paints a SOLID area: six adjacent pixels on one row is far more than any
  // antialiasing fringe and far less than the 26-px glyph of a real checkbox.
  const accent = (r, g, b) => r < 70 && b > 140 && b - g > 60
  let hits = 0
  for (let y = 0; y < info.height; y += 1) {
    let run = 0
    for (let x = 0; x < info.width; x += 1) {
      const i = (y * info.width + x) * info.channels
      if (accent(data[i], data[i + 1], data[i + 2])) {
        run += 1
      } else {
        if (run >= 6) hits += run
        run = 0
      }
    }
    if (run >= 6) hits += run
  }
  return hits
}

async function main() {
  const dir = process.argv[2]
  if (!dir) throw new Error("usage: measure-codevalanche-installer-contrast.mjs <shots dir>")
  console.log("| page | pair | A | B | ratio | AA |")
  console.log("|---|---|---|---|---|---|")
  for (const row of SAMPLES) {
    const [file, label] = row
    const full = path.join(dir, file)
    const boundary = Array.isArray(row[2])
    const { background, ink, ratio } = boundary
      ? await samplePair(full, row[2], row[3])
      : await sampleText(full, [row[2], row[3], row[4], row[5]])
    const flat = hex(ink) === hex(background)
    console.log(
      `| ${file} | ${label} | ${hex(ink)} | ${hex(background)} | ${flat ? "same colour" : `${ratio.toFixed(1)}:1`} `
      + `| ${flat ? "-" : ratio >= 4.5 ? "pass" : ratio >= 3 ? "large/graphic only" : "FAIL"} |`,
    )
  }
  // The second-accent check, which no ratio can express: a page may not contain
  // the Windows system accent at all. #005FB8 is what a themed checkbox, radio or
  // progress bar paints, it is 2.04:1 from CV_ACCENT, and it is what the
  // maintenance page and the uninstaller's checkbox were painted in until
  // 2026-09-05. The band is generous (any strong blue), so a near-miss still trips.
  let offenders = 0
  for (const file of [...new Set(SAMPLES.map((row) => row[0]))]) {
    const hits = await systemAccentPixels(path.join(dir, file))
    if (hits > 0) offenders += 1
    console.log(`| ${file} | Windows system accent pixels | ${hits} | ${hits === 0 ? "none" : "FAIL"} |`)
  }
  console.log(`\n${SAMPLES.length} rows measured; ${offenders} page(s) carrying the system accent.`)
  if (offenders > 0) process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
