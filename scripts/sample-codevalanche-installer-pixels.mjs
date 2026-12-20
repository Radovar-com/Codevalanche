// Reads raw pixels out of an installer screenshot, for the two questions the
// contrast table cannot answer on its own: "what is actually IN this rectangle"
// and "where does each colour start and stop along this row".
//
// It exists because the 2026-09-05 grey-checkbox defect was invisible to every
// summary: the control was the right size, in the right place, with the right
// window styles, and the contrast harness's single-rectangle heuristic reported
// a plausible pair. Only the histogram - #7e878b x1540 where #10373a x964 was
// claimed - showed it.
//
// Usage:
//   node scripts/sample-codevalanche-installer-pixels.mjs hist <png> <x> <y> <w> <h>
//   node scripts/sample-codevalanche-installer-pixels.mjs row  <png> <y> <x0> <x1>
//
// Rectangles for the pages this lane ships are in RECEIPT-installer-redesign.md.
// At 192 DPI with the window at 918,220 the launch checkbox is `hist <png> 113 1502 44 44`
// and the action chip's left edge is `row <png> 1520 1540 1600`.

import path from "node:path"
import { fileURLToPath } from "node:url"
import sharp from "sharp"

const hex = (r, g, b) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`

async function raw(file, left, top, width, height) {
  return sharp(file).extract({ left, top, width, height }).raw().toBuffer({ resolveWithObject: true })
}

async function hist(file, x, y, w, h) {
  const { data, info } = await raw(file, x, y, w, h)
  const counts = new Map()
  for (let i = 0; i < data.length; i += info.channels) {
    const key = hex(data[i], data[i + 1], data[i + 2])
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1])
  console.log(
    `${path.basename(file)} [${x},${y} ${w}x${h}] ${w * h}px  `
    + sorted.slice(0, 8).map(([k, v]) => `${k} x${v}`).join("  "),
  )
}

async function row(file, y, x0, x1) {
  const { data, info } = await raw(file, x0, y, x1 - x0, 1)
  const runs = []
  for (let i = 0; i < data.length; i += info.channels) {
    const key = hex(data[i], data[i + 1], data[i + 2])
    const x = x0 + i / info.channels
    if (runs.length === 0 || runs[runs.length - 1].key !== key) runs.push({ key, from: x, to: x })
    else runs[runs.length - 1].to = x
  }
  console.log(
    `${path.basename(file)} y=${y}  `
    + runs.map((r) => `${r.key}[${r.from}-${r.to}]`).join(" "),
  )
}

async function main() {
  const [mode, file, ...rest] = process.argv.slice(2)
  const numbers = rest.map(Number)
  if (mode === "hist" && numbers.length === 4) await hist(file, ...numbers)
  else if (mode === "row" && numbers.length === 3) await row(file, ...numbers)
  else {
    throw new Error(
      "usage: sample-codevalanche-installer-pixels.mjs hist <png> <x> <y> <w> <h>\n"
      + "       sample-codevalanche-installer-pixels.mjs row  <png> <y> <x0> <x1>",
    )
  }
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
