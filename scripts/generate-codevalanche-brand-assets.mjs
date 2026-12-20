/**
 * THE one generator for every Codevalanche raster identity asset.
 *
 * SOURCE OF TRUTH. The owner's final master SVGs live in `public/brand/`
 * (2026-09-06, "Codevalanche_FINAL_SVG_Master"): the three-ribbon mark as
 * `codevalanche-logo-black.svg` (light surfaces) and `codevalanche-logo-white.svg`
 * (dark surfaces), and four finished app-icon tiles. Nothing here redraws,
 * simplifies, stylizes or re-proportions that geometry:
 *
 *   - tiles and marks are the master files VERBATIM;
 *   - rasters (PNG, ICO, ICNS, the shell's first frame) are the master files
 *     rasterized at the requested size, aspect ratio preserved;
 *   - the two wordmark lockups nest the master mark unchanged beside the name.
 *
 * WHAT DEFECT THIS PREVENTS. Before 2026-09-05 the product carried five
 * different marks (a swoosh ICO, a glass-slab PNG, a template "v0", a starter
 * glyph, a sparkle wand), because every hand-drawn copy is a place the identity
 * can drift. So there is exactly one source folder and one script, and
 * `tests/codevalanche-brand-assets.test.mts` fails the moment a committed asset
 * stops matching what this script renders.
 *
 * Run from the repository root, which is where `sharp` resolves:
 *
 *   node scripts/generate-codevalanche-brand-assets.mjs           write the assets
 *   node scripts/generate-codevalanche-brand-assets.mjs --check   report drift, write nothing
 *   node scripts/generate-codevalanche-brand-assets.mjs --out DIR write into DIR instead
 *
 * The outputs are COMMITTED. This is a regeneration tool, not a build step:
 * packaging must never depend on `sharp` being installed.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))

/** The folder holding the owner's master files. Everything below is derived from them. */
export const BRAND_MASTER_DIR = Object.freeze(["public", "brand"])

/** The master files, by role. The file names are the owner's. */
export const BRAND_MASTERS = Object.freeze({
  markBlack: "codevalanche-logo-black.svg",
  markWhite: "codevalanche-logo-white.svg",
  markGradient: "codevalanche-logo-gradient.svg",
  appIconDark: "codevalanche-appicon-dark.svg",
  appIconLight: "codevalanche-appicon-light.svg",
  appIconBlue: "codevalanche-appicon-blue.svg",
  appIconGradient: "codevalanche-appicon-gradient.svg",
})

/**
 * The app-icon sets the product offers (Settings > Appearance > App icon, the
 * taskbar, the installer). Each is one master tile, used as-is.
 *
 * `tile` and `body` name the flat colours a raster of the tile must carry so
 * the drift test can measure them; a gradient tile has no single body colour.
 */
export const CODEVALANCHE_ICON_SETS = Object.freeze([
  Object.freeze({ id: "default", master: BRAND_MASTERS.appIconDark, tile: "#0B0F14", body: "#FFFFFF", label: "Dark" }),
  Object.freeze({ id: "light", master: BRAND_MASTERS.appIconLight, tile: "#FFFFFF", body: "#0B0F14", label: "Light" }),
  Object.freeze({ id: "blue", master: BRAND_MASTERS.appIconBlue, tile: "#2F67FF", body: "#FFFFFF", label: "Blue" }),
  Object.freeze({ id: "midnight", master: BRAND_MASTERS.appIconGradient, tile: "#0B0F14", body: null, label: "Gradient" }),
])

export const DEFAULT_ICON_SET_ID = "default"

/** The master tiles are 1024 canvases with a 220 radius (21.5%). */
export const TILE_GEOMETRY = Object.freeze({ canvas: 1024, radius: 220 })

/** Windows shell sizes, small to large; the ICO carries all nine. */
export const WINDOWS_ICON_SIZES = Object.freeze([16, 20, 24, 32, 40, 48, 64, 128, 256])

/** macOS ICNS representations (the modern PNG-payload types). */
export const ICNS_REPRESENTATIONS = Object.freeze([
  Object.freeze({ type: "ic04", size: 16 }),
  Object.freeze({ type: "ic05", size: 32 }),
  Object.freeze({ type: "ic07", size: 128 }),
  Object.freeze({ type: "ic08", size: 256 }),
  Object.freeze({ type: "ic09", size: 512 }),
  Object.freeze({ type: "ic10", size: 1024 }),
  Object.freeze({ type: "ic11", size: 32 }),
  Object.freeze({ type: "ic12", size: 64 }),
  Object.freeze({ type: "ic13", size: 256 }),
  Object.freeze({ type: "ic14", size: 512 }),
])

/**
 * The wordmark lockups (`/codevalanche-logo.svg`, `/codevalanche-logo-light.svg`):
 * the master mark, unchanged, beside the name. The name is text in the UI's
 * own font stack, exactly as the previous lockups set it.
 */
export const LOCKUP_GEOMETRY = Object.freeze({
  width: 800,
  height: 180,
  markHeight: 150,
  markTop: 15,
  textX: 285,
  textY: 114,
  fontSize: 70,
})

export function readBrandMaster(name, repoRoot = REPO_ROOT) {
  return readFileSync(path.join(repoRoot, ...BRAND_MASTER_DIR, name), "utf8").replace(/\r\n/g, "\n")
}

/**
 * The mark master's viewBox and its path elements, read out of the file. The
 * `d` attributes are never touched; only `fill` may be re-coloured for a
 * surface (the brand book approves the mark in black, white and gradient).
 */
export function readMarkMaster(svgText) {
  const viewBox = /viewBox="([^"]+)"/.exec(svgText)?.[1]
  if (!viewBox) throw new Error("the mark master has no viewBox")
  const paths = [...svgText.matchAll(/<path\b[^>]*\bd="([^"]+)"[^>]*\/?>/g)].map((match) => match[1])
  if (paths.length !== 3) throw new Error(`the mark master must carry the three ribbons, found ${paths.length} paths`)
  const [minX, minY, width, height] = viewBox.split(/\s+/).map(Number)
  return Object.freeze({ viewBox, minX, minY, width, height, paths: Object.freeze(paths) })
}

/**
 * Signatures of the mark's geometry: the opening of each ribbon path. The drift
 * test scans the product for these outside the master folder and this
 * generator's outputs, so no surface can keep a hand-pasted copy.
 */
export const MARK_GEOMETRY_SIGNATURES = Object.freeze(["M 936.000 392.409", "M278 210", "M20 12 C17", "M20 12C17"])

/**
 * Accents retired with the old marks. A source file that still names one is a
 * surface that kept drawing the old identity.
 */
export const RETIRED_ACCENT_HEXES = Object.freeze(["#7C61FF", "#5A72FF", "#E50914"])

/** The mark as an inline SVG element, in one flat colour, geometry verbatim. */
export function renderMarkSvg(mark, { fill, className = null, extraAttributes = "" } = {}) {
  const classAttribute = className ? ` class="${className}"` : ""
  const paths = mark.paths.map((d) => `<path d="${d}" fill="${fill}"/>`).join("\n  ")
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${mark.viewBox}" role="img" aria-label="Codevalanche"${classAttribute}${extraAttributes}>\n  ${paths}\n</svg>\n`
}

/** The wordmark lockup: the master mark nested unchanged, then the name. */
export function renderLockupSvg(mark, { markFill, textFill }) {
  const { width, height, markHeight, markTop, textX, textY, fontSize } = LOCKUP_GEOMETRY
  const markWidth = Math.round((markHeight * mark.width) / mark.height * 100) / 100
  const paths = mark.paths.map((d) => `    <path d="${d}" fill="${markFill}"/>`).join("\n")
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Codevalanche">`,
    `  <svg x="0" y="${markTop}" width="${markWidth}" height="${markHeight}" viewBox="${mark.viewBox}">`,
    paths,
    `  </svg>`,
    `  <text x="${textX}" y="${textY}" fill="${textFill}" font-family="Inter, system-ui, -apple-system, Segoe UI, sans-serif" font-size="${fontSize}" font-weight="700" letter-spacing="0">Codevalanche</text>`,
    `</svg>`,
    ``,
  ].join("\n")
}

export const SKELETON_MARK_BEGIN = "<!-- codevalanche-brand-mark-begin -->"
export const SKELETON_MARK_END = "<!-- codevalanche-brand-mark-end -->"

/**
 * The shell's first frame (studio-skeleton.html) draws the mark inline, in
 * white on its own dark strip, before any network round-trip. Same paths.
 */
export function renderSkeletonMarkSvg(mark, { indent = "    " } = {}) {
  const paths = mark.paths.map((d) => `${indent}  <path d="${d}" fill="#FFFFFF"/>`).join("\n")
  return [
    `${indent}<svg class="mark" viewBox="${mark.viewBox}" aria-hidden="true" focusable="false">`,
    paths,
    `${indent}</svg>`,
  ].join("\n")
}

export function spliceSkeletonMark(htmlText, fragment) {
  const begin = htmlText.indexOf(SKELETON_MARK_BEGIN)
  const end = htmlText.indexOf(SKELETON_MARK_END)
  if (begin < 0 || end < 0 || end < begin) throw new Error("studio-skeleton.html has no brand-mark sentinels")
  const head = htmlText.slice(0, begin + SKELETON_MARK_BEGIN.length)
  const tail = htmlText.slice(end)
  return `${head}\n${fragment}\n${tail}`
}

export function relativeLuminance([r, g, b]) {
  const channel = (value) => {
    const v = value / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

export function contrastRatio(foreground, background) {
  const a = relativeLuminance(foreground)
  const b = relativeLuminance(background)
  const [light, dark] = a >= b ? [a, b] : [b, a]
  return (light + 0.05) / (dark + 0.05)
}

/**
 * ICO container with PNG payloads in every frame.
 *
 * Width/height byte 0 is ICO's encoding for 256, which is why 256 is special-
 * cased rather than truncated to 0 by accident.
 */
export function encodeIco(frames) {
  const header = Buffer.alloc(6 + frames.length * 16)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(frames.length, 4)
  let imageOffset = header.length
  frames.forEach(({ size, png }, index) => {
    const entry = 6 + index * 16
    header.writeUInt8(size >= 256 ? 0 : size, entry)
    header.writeUInt8(size >= 256 ? 0 : size, entry + 1)
    header.writeUInt8(0, entry + 2)
    header.writeUInt8(0, entry + 3)
    header.writeUInt16LE(1, entry + 4)
    header.writeUInt16LE(32, entry + 6)
    header.writeUInt32LE(png.length, entry + 8)
    header.writeUInt32LE(imageOffset, entry + 12)
    imageOffset += png.length
  })
  return Buffer.concat([header, ...frames.map((frame) => frame.png)])
}

/** ICNS container: 8-byte magic + length, then `type`+length+payload chunks. */
export function encodeIcns(representations) {
  const chunks = representations.map(({ type, png }) => {
    const chunk = Buffer.alloc(8 + png.length)
    chunk.write(type, 0, "ascii")
    chunk.writeUInt32BE(chunk.length, 4)
    png.copy(chunk, 8)
    return chunk
  })
  const total = 8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const header = Buffer.alloc(8)
  header.write("icns", 0, "ascii")
  header.writeUInt32BE(total, 4)
  return Buffer.concat([header, ...chunks])
}

/**
 * Every asset this script owns, and where it goes. One table so the receipt,
 * the test and the brand sheet can all read the same list rather than three
 * drifting copies.
 *
 *   tile      the set's master tile, verbatim
 *   mark      the mark master, verbatim (`variant`: black | white | gradient)
 *   lockup    the wordmark lockup composed from the mark master
 *   png/ico/icns   the set's tile rasterized
 *   html-fragment  the mark spliced inline into the shell's first frame
 */
export const BRAND_ASSET_PLAN = Object.freeze([
  // Tauri: the bundle/window/taskbar/installer icon and the alternative sets.
  { kind: "ico", set: "default", to: "desktop/src-tauri/app-icons/icon.ico" },
  { kind: "ico", set: "light", to: "desktop/src-tauri/app-icons/codevalanche-app-icon-light.ico" },
  { kind: "ico", set: "blue", to: "desktop/src-tauri/app-icons/codevalanche-app-icon-blue.ico" },
  { kind: "ico", set: "midnight", to: "desktop/src-tauri/app-icons/codevalanche-app-icon-midnight.ico" },
  { kind: "icns", set: "default", to: "desktop/src-tauri/app-icons/icon.icns" },
  { kind: "png", set: "default", size: 256, to: "desktop/src-tauri/app-icons/icon-256.png" },
  { kind: "png", set: "default", size: 1024, to: "desktop/src-tauri/app-icons/codevalanche-app-icon-default-1024.png" },
  { kind: "png", set: "default", size: 512, to: "desktop/src-tauri/app-icons/codevalanche-app-icon-default-512.png" },
  { kind: "png", set: "light", size: 512, to: "desktop/src-tauri/app-icons/codevalanche-app-icon-light-512.png" },
  { kind: "png", set: "blue", size: 512, to: "desktop/src-tauri/app-icons/codevalanche-app-icon-blue-512.png" },
  { kind: "png", set: "midnight", size: 512, to: "desktop/src-tauri/app-icons/codevalanche-app-icon-midnight-512.png" },
  // The icon gallery previews (Settings > Appearance) and the title bar.
  { kind: "tile", set: "default", to: "public/app-icons/codevalanche-app-icon-default.svg" },
  { kind: "tile", set: "light", to: "public/app-icons/codevalanche-app-icon-light.svg" },
  { kind: "tile", set: "blue", to: "public/app-icons/codevalanche-app-icon-blue.svg" },
  { kind: "tile", set: "midnight", to: "public/app-icons/codevalanche-app-icon-midnight.svg" },
  { kind: "png", set: "default", size: 64, to: "public/app-icons/codevalanche-app-icon-default-64.png" },
  { kind: "png", set: "default", size: 360, to: "public/app-icons/codevalanche-app-icon-default-360.png" },
  // The mark for UI chrome (sidebar, headers): white on dark, black on light.
  { kind: "mark", variant: "white", to: "public/codevalanche-mark.svg" },
  { kind: "mark", variant: "black", to: "public/codevalanche-mark-light.svg" },
  // The wordmark lockups the branding config points at.
  { kind: "lockup", variant: "white", to: "public/codevalanche-logo.svg" },
  { kind: "lockup", variant: "black", to: "public/codevalanche-logo-light.svg" },
  // Web: favicon, PWA icons, Apple touch icon.
  { kind: "tile", set: "default", to: "public/codevalanche-favicon.svg" },
  { kind: "png", set: "default", size: 32, to: "public/codevalanche-studio-icon-32.png" },
  { kind: "png", set: "default", size: 180, to: "public/codevalanche-studio-icon-180.png" },
  { kind: "png", set: "default", size: 192, to: "public/codevalanche-studio-icon-192.png" },
  { kind: "png", set: "default", size: 512, to: "public/codevalanche-studio-icon-512.png" },
  // Keycloak login theme.
  { kind: "mark", variant: "white", to: "infra/keycloak/themes/codevalanche/login/resources/img/codevalanche-mark.svg" },
  { kind: "tile", set: "default", to: "infra/keycloak/themes/codevalanche/login/resources/img/favicon.svg" },
  // The shell's first frame.
  { kind: "html-fragment", to: "desktop/src-tauri/shell-assets/studio-skeleton.html" },
])

/**
 * Files the old identities lived in. The drift test fails if any comes back.
 */
export const RETIRED_BRAND_ASSETS = Object.freeze([
  "desktop/src-tauri/app-icons/codevalanche-loop-master-1024.png",
  "desktop/src-tauri/installer-assets/codevalanche-setup.ico",
  "public/apple-icon.png",
  "public/codevalanche-studio-favicon.svg",
  "public/icon-dark-32x32.png",
  "public/icon-light-32x32.png",
  "public/icon.svg",
  "public/logo-dps.png",
  "public/placeholder-logo.png",
  "public/placeholder-logo.svg",
])

function setById(id) {
  const found = CODEVALANCHE_ICON_SETS.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`unknown icon set ${id}`)
  return found
}

const MARK_VARIANT_FILES = Object.freeze({
  black: BRAND_MASTERS.markBlack,
  white: BRAND_MASTERS.markWhite,
  gradient: BRAND_MASTERS.markGradient,
})

const LOCKUP_COLOURS = Object.freeze({
  white: { markFill: "#FFFFFF", textFill: "#FFFFFF" },
  black: { markFill: "#0B0F14", textFill: "#0B0F14" },
})

/**
 * One asset's bytes. `masters` is the loaded master texts; `sharp` is passed
 * in so this module stays importable without it.
 */
export async function renderBrandAsset(entry, { masters, sharp, repoRoot = REPO_ROOT }) {
  if (entry.kind === "tile") {
    return Buffer.from(masters[setById(entry.set).master], "utf8")
  }
  if (entry.kind === "mark") {
    return Buffer.from(masters[MARK_VARIANT_FILES[entry.variant]], "utf8")
  }
  if (entry.kind === "lockup") {
    const mark = readMarkMaster(masters[BRAND_MASTERS.markBlack])
    return Buffer.from(renderLockupSvg(mark, LOCKUP_COLOURS[entry.variant]), "utf8")
  }
  if (entry.kind === "html-fragment") {
    const mark = readMarkMaster(masters[BRAND_MASTERS.markWhite])
    const current = readFileSync(path.join(repoRoot, entry.to), "utf8").replace(/\r\n/g, "\n")
    return Buffer.from(spliceSkeletonMark(current, renderSkeletonMarkSvg(mark)), "utf8")
  }
  const tile = Buffer.from(masters[setById(entry.set).master], "utf8")
  const png = async (size) =>
    sharp(tile, { density: Math.max(72, Math.ceil((size / TILE_GEOMETRY.canvas) * 72)) })
      .resize(size, size, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png({ compressionLevel: 9 })
      .toBuffer()
  if (entry.kind === "png") return png(entry.size)
  if (entry.kind === "ico") {
    const frames = []
    for (const size of WINDOWS_ICON_SIZES) frames.push({ size, png: await png(size) })
    return encodeIco(frames)
  }
  if (entry.kind === "icns") {
    const representations = []
    for (const { type, size } of ICNS_REPRESENTATIONS) representations.push({ type, png: await png(size) })
    return encodeIcns(representations)
  }
  throw new Error(`unknown asset kind ${entry.kind}`)
}

export function loadBrandMasters(repoRoot = REPO_ROOT) {
  const masters = {}
  for (const name of Object.values(BRAND_MASTERS)) masters[name] = readBrandMaster(name, repoRoot)
  return masters
}

export async function renderAllBrandAssets({ repoRoot = REPO_ROOT, sharp } = {}) {
  const masters = loadBrandMasters(repoRoot)
  const rendered = []
  for (const entry of BRAND_ASSET_PLAN) {
    rendered.push({ ...entry, bytes: await renderBrandAsset(entry, { masters, sharp, repoRoot }) })
  }
  return rendered
}

async function main() {
  const { default: sharp } = await import("sharp")
  const args = process.argv.slice(2)
  const check = args.includes("--check")
  const outIndex = args.indexOf("--out")
  const outRoot = outIndex >= 0 ? path.resolve(args[outIndex + 1]) : REPO_ROOT
  const rendered = await renderAllBrandAssets({ sharp })
  let drift = 0
  for (const entry of rendered) {
    const target = path.join(outRoot, entry.to)
    if (check) {
      const current = existsSync(target) ? readFileSync(target) : null
      const same = current !== null && current.equals(entry.bytes)
      if (!same) drift += 1
      console.log(`${same ? "ok     " : "DRIFT  "} ${entry.to}`)
      continue
    }
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, entry.bytes)
    console.log(`wrote  ${entry.to} (${entry.bytes.length} bytes)`)
  }
  if (check) {
    if (drift > 0) {
      console.error(`${drift} brand asset(s) drifted from the generator; run without --check to regenerate`)
      process.exitCode = 1
    } else {
      console.log(`every brand asset matches the generator (${rendered.length} checked)`)
    }
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  })
}
