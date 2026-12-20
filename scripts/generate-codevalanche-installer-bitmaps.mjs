// Generates the two NSIS installer bitmaps from the app icon set.
//
//   desktop/src-tauri/installer-assets/installerHeader.bmp   the mark in the header band
//   desktop/src-tauri/installer-assets/installerSidebar.bmp  the welcome/finish side band
//
// Both are painted with the codevalanche.com palette (mint on near-black, the
// owner's 2026-08-31 choice over the app navy). They are emitted at 2x the
// logical size the installer lays them out at (installer-ui.nsh scales them
// to the live DPI with a HALFTONE StretchBlt), so a 100% and a 200% display
// both get a sharp mark rather than a nearest-neighbour blow-up of a 96-DPI
// asset. The 24-bit BMP writer is inline: sharp does not emit BMP, and NSIS
// reads nothing else.
//
// Usage:
//   node scripts/generate-codevalanche-installer-bitmaps.mjs            write the assets
//   node scripts/generate-codevalanche-installer-bitmaps.mjs --check    fail if they are stale
//   node scripts/generate-codevalanche-installer-bitmaps.mjs --out DIR  write elsewhere

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import sharp from "sharp"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
// BRAND-SPEC-20260905 section 1: the canonical mark, and nothing else, is
// public/codevalanche-mark.svg. The app-icons PNG this script used to read is
// the retired swoosh set's tile; reading the SVG also means the installer
// follows the brand lane's source of truth rather than a second hand-made copy.
const MARK_SVG = path.join(repoRoot, "public", "codevalanche-mark.svg")
const ASSETS_DIR = path.join(repoRoot, "desktop", "src-tauri", "installer-assets")

// The codevalanche.com palette, BRAND-SPEC-20260905 section 3.
export const CODEVALANCHE_INSTALLER_PALETTE = Object.freeze({
  background: "#07090b",
  backgroundRaised: "#0d1114",
  mint: "#66efe6",
  text: "#eef4f5",
})

// Logical (96-DPI) sizes the installer reserves for each bitmap, and the
// density they are rendered at. installer-ui.nsh owns the same numbers as
// CV_HEADER_MARK / CV_SIDEBAR_MARK; the test pins both sides together.
//
// Both bitmaps are now one mark on one flat surface and nothing else. The
// sidebar BAND is painted by a static control in installer-ui.nsh rather than
// by a tall bitmap, so the mark keeps its aspect ratio whatever the window
// height is, and there is nothing else in the band to stretch: the owner
// rejected the 2026-09-05 11:00 preview partly for the four "avalanche pixels"
// that used to fall down this band and for the tile that read as a second mark.
export const CODEVALANCHE_INSTALLER_BITMAPS = Object.freeze({
  scale: 2,
  header: Object.freeze({ file: "installerHeader.bmp", logicalWidth: 40, logicalHeight: 40 }),
  sidebar: Object.freeze({ file: "installerSidebar.bmp", logicalWidth: 96, logicalHeight: 96 }),
})

/** 24-bit bottom-up BMP with 4-byte padded rows; input is packed RGBA. */
export function encodeBmp24(width, height, rgba) {
  if (rgba.length !== width * height * 4) throw new Error("encodeBmp24: buffer size does not match dimensions")
  const rowBytes = Math.ceil((width * 3) / 4) * 4
  const pixelBytes = rowBytes * height
  const out = Buffer.alloc(54 + pixelBytes)
  out.write("BM", 0, "ascii")
  out.writeUInt32LE(out.length, 2)
  out.writeUInt32LE(0, 6)
  out.writeUInt32LE(54, 10)
  out.writeUInt32LE(40, 14)
  out.writeInt32LE(width, 18)
  out.writeInt32LE(height, 22)
  out.writeUInt16LE(1, 26)
  out.writeUInt16LE(24, 28)
  out.writeUInt32LE(0, 30)
  out.writeUInt32LE(pixelBytes, 34)
  out.writeInt32LE(2835, 38)
  out.writeInt32LE(2835, 42)
  out.writeUInt32LE(0, 46)
  out.writeUInt32LE(0, 50)
  for (let y = 0; y < height; y += 1) {
    const srcRow = (height - 1 - y) * width * 4
    const dstRow = 54 + y * rowBytes
    for (let x = 0; x < width; x += 1) {
      const s = srcRow + x * 4
      const d = dstRow + x * 3
      out[d] = rgba[s + 2]
      out[d + 1] = rgba[s + 1]
      out[d + 2] = rgba[s]
    }
  }
  return out
}

/** Reads width/height back out of a BMP header (for the check and the test). */
export function readBmpDimensions(bytes) {
  if (bytes.length < 54 || bytes.toString("ascii", 0, 2) !== "BM") throw new Error("not a BMP file")
  return { width: bytes.readInt32LE(18), height: Math.abs(bytes.readInt32LE(22)), bitsPerPixel: bytes.readUInt16LE(28) }
}

async function renderMark(sizePx) {
  return sharp(readFileSync(MARK_SVG), { density: 384 }).resize(sizePx, sizePx, { fit: "contain", background: "#00000000" }).png().toBuffer()
}

async function flatten(width, height, background, composites) {
  const raw = await sharp({ create: { width, height, channels: 4, background } })
    .composite(composites)
    .raw()
    .toBuffer({ resolveWithObject: true })
  return encodeBmp24(raw.info.width, raw.info.height, raw.data)
}

/** The header mark: the canonical mark on the page background, nothing else. */
export async function renderHeaderBitmap() {
  const { scale, header } = CODEVALANCHE_INSTALLER_BITMAPS
  const width = header.logicalWidth * scale
  const height = header.logicalHeight * scale
  const mark = await renderMark(width)
  return flatten(width, height, CODEVALANCHE_INSTALLER_PALETTE.background, [{ input: mark, left: 0, top: 0 }])
}

/**
 * The welcome/finish side band's mark: the canonical mark on `--bg-raised`,
 * nothing else (BRAND-SPEC section 5). The band itself is a flat static in
 * installer-ui.nsh, so this bitmap is square and never stretched.
 */
export async function renderSidebarBitmap() {
  const { scale, sidebar } = CODEVALANCHE_INSTALLER_BITMAPS
  const width = sidebar.logicalWidth * scale
  const height = sidebar.logicalHeight * scale
  const mark = await renderMark(width)
  return flatten(width, height, CODEVALANCHE_INSTALLER_PALETTE.backgroundRaised, [{ input: mark, left: 0, top: 0 }])
}

export async function renderCodevalancheInstallerBitmaps() {
  return {
    [CODEVALANCHE_INSTALLER_BITMAPS.header.file]: await renderHeaderBitmap(),
    [CODEVALANCHE_INSTALLER_BITMAPS.sidebar.file]: await renderSidebarBitmap(),
  }
}

async function runCli() {
  const checkOnly = process.argv.includes("--check")
  const outIndex = process.argv.indexOf("--out")
  const outDir = outIndex >= 0 ? path.resolve(process.argv[outIndex + 1]) : ASSETS_DIR
  const rendered = await renderCodevalancheInstallerBitmaps()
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
      console.log(`[installer-bitmaps] ${label}: ${upToDate ? "up to date" : "STALE"}`)
      continue
    }
    writeFileSync(target, bytes)
    console.log(`[installer-bitmaps] wrote ${target} (${label})`)
  }
  if (stale > 0) throw new Error(`[installer-bitmaps] ${stale} bitmap(s) stale - re-run without --check`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
