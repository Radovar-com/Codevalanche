/**
 * The installer's HERO bitmaps: the Codevalanche mark on the light canvas the
 * installer page uses (BRAND-SPEC-20260905 section 9), at the three scales the
 * NSIS template needs.
 *
 * SOURCE OF TRUTH. The mark is the owner's master `public/brand/codevalanche-logo-black.svg`
 * (2026-09-06), rasterized as-is: no dashes, no frame, no second interpretation
 * — the brand book forbids adding coding symbols, borders or a dot to the mark.
 * The mark keeps its own aspect ratio and sits centred in the hero box.
 *
 *   node scripts/generate-codevalanche-installer-hero-assets.mjs           write the bitmaps
 *   node scripts/generate-codevalanche-installer-hero-assets.mjs --check   report drift
 *   node scripts/generate-codevalanche-installer-hero-assets.mjs --out DIR write into DIR
 *
 * The outputs are COMMITTED; packaging never depends on `sharp`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import sharp from "sharp"

import { encodeBmp24, readBmpDimensions } from "./generate-codevalanche-installer-bitmaps.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const MARK_MASTER_SVG = path.join(repoRoot, "public", "brand", "codevalanche-logo-black.svg")
const ASSETS_DIR = path.join(repoRoot, "desktop", "src-tauri", "installer-assets")

/** The light installer canvas (section 9). The NSIS palette pins the same value. */
export const CODEVALANCHE_BRAND_LIGHT_CANVAS = Object.freeze({
  canvas: "#f7f9fa",
})

/**
 * The hero, at the three scales section 9 names. `mark` is the width of the
 * mark inside the 360 tile; the 450 and 720 assets are the 360 one at 1.25x
 * and 2x, not second hand-tuned layouts.
 */
export const CODEVALANCHE_BRAND_HERO = Object.freeze({
  file: "installerHero.bmp",
  file125: "installerHero-125.bmp",
  file2x: "installerHero-2x.bmp",
  size: 360,
  size125: 450,
  size2x: 720,
  mark: 300,
})

/** The hero canvas as an SVG string at the requested size: the light ground only. */
export function renderCodevalancheHeroSvg(size = CODEVALANCHE_BRAND_HERO.size) {
  const { canvas } = CODEVALANCHE_BRAND_LIGHT_CANVAS
  return `<svg width="${size}" height="${size}" viewBox="0 0 360 360" xmlns="http://www.w3.org/2000/svg">`
    + `<rect x="0" y="0" width="360" height="360" fill="${canvas}"/>`
    + "</svg>"
}

async function renderMark(widthPx) {
  const image = sharp(readFileSync(MARK_MASTER_SVG), { density: 600 })
  const meta = await image.metadata()
  const heightPx = Math.round((widthPx * meta.height) / meta.width)
  return {
    png: await image.resize(widthPx, heightPx, { fit: "contain", background: "#00000000" }).png().toBuffer(),
    width: widthPx,
    height: heightPx,
  }
}

/** One hero tile at `size`: the light canvas with the master mark centred on it. */
export async function renderCodevalancheHeroBitmap(size = CODEVALANCHE_BRAND_HERO.size) {
  const scale = size / CODEVALANCHE_BRAND_HERO.size
  const svg = Buffer.from(renderCodevalancheHeroSvg(size), "utf8")
  const mark = await renderMark(Math.round(CODEVALANCHE_BRAND_HERO.mark * scale))
  const left = Math.round((size - mark.width) / 2)
  const top = Math.round((size - mark.height) / 2)
  const raw = await sharp(svg)
    .composite([{ input: mark.png, left, top }])
    .raw()
    .toBuffer({ resolveWithObject: true })
  return encodeBmp24(raw.info.width, raw.info.height, raw.data)
}

export async function renderCodevalancheBrandAssets() {
  return {
    [CODEVALANCHE_BRAND_HERO.file]: await renderCodevalancheHeroBitmap(CODEVALANCHE_BRAND_HERO.size),
    [CODEVALANCHE_BRAND_HERO.file125]: await renderCodevalancheHeroBitmap(CODEVALANCHE_BRAND_HERO.size125),
    [CODEVALANCHE_BRAND_HERO.file2x]: await renderCodevalancheHeroBitmap(CODEVALANCHE_BRAND_HERO.size2x),
  }
}

async function runCli() {
  const checkOnly = process.argv.includes("--check")
  const outIndex = process.argv.indexOf("--out")
  const outDir = outIndex >= 0 ? path.resolve(process.argv[outIndex + 1]) : ASSETS_DIR
  const rendered = await renderCodevalancheBrandAssets()
  let stale = 0
  mkdirSync(outDir, { recursive: true })
  for (const [name, bytes] of Object.entries(rendered)) {
    const target = path.join(outDir, name)
    const dims = readBmpDimensions(bytes)
    const label = `${name} ${dims.width}x${dims.height}x${dims.bitsPerPixel} ${bytes.length} bytes`
    if (checkOnly) {
      const current = existsSync(target) ? readFileSync(target) : null
      const upToDate = current !== null && current.equals(bytes)
      if (!upToDate) stale += 1
      console.log(`[brand-assets] ${label}: ${upToDate ? "up to date" : "STALE"}`)
      continue
    }
    writeFileSync(target, bytes)
    console.log(`[brand-assets] wrote ${target} (${label})`)
  }
  if (stale > 0) throw new Error(`[brand-assets] ${stale} asset(s) stale - re-run without --check`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
