/**
 * Local bytes for every picture the response gallery shows.
 *
 * The gallery never reaches the internet: an external image, a YouTube still
 * and a CDN chart library are all answered from here by Playwright routing
 * (`tests/e2e/codevalanche-studio-response-gallery.spec.ts`). The PNGs are
 * drawn by a tiny encoder below so no binary file has to be committed, and
 * each one is recognisable in a screenshot (bars, a play still, a checker).
 */
import crypto from "node:crypto"
import zlib from "node:zlib"

type Rgb = readonly [number, number, number]

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Buffer): number {
  let c = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) c = CRC_TABLE[(c ^ bytes[index]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typed), 0)
  return Buffer.concat([length, typed, crc])
}

/** An 8-bit RGB PNG, one call of `paint` per pixel. */
export function encodeResponseGalleryPng(width: number, height: number, paint: (x: number, y: number) => Rgb): Buffer {
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paint(x, y)
      const offset = y * stride + 1 + x * 3
      raw[offset] = r
      raw[offset + 1] = g
      raw[offset + 2] = b
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  header[10] = 0
  header[11] = 0
  header[12] = 0
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

function barChart(width: number, height: number, bars: readonly { from: number; to: number; top: number; color: Rgb }[]): Buffer {
  const background: Rgb = [248, 250, 252]
  const axis: Rgb = [100, 116, 139]
  return encodeResponseGalleryPng(width, height, (x, y) => {
    if (y === height - 12 || x === 12) return axis
    const bar = bars.find((candidate) => x >= candidate.from && x < candidate.to)
    if (bar && y >= bar.top && y < height - 12) return bar.color
    return background
  })
}

/** What the image proxy answers for an ordinary external image: a bar chart. */
export const RESPONSE_GALLERY_EXTERNAL_IMAGE_PNG = barChart(360, 200, [
  { from: 40, to: 90, top: 90, color: [14, 165, 233] },
  { from: 120, to: 170, top: 50, color: [34, 197, 94] },
  { from: 200, to: 250, top: 120, color: [249, 115, 22] },
  { from: 280, to: 330, top: 70, color: [168, 85, 247] },
])

/** What the image proxy answers for a YouTube still: a dark frame with a red "play" block. */
export const RESPONSE_GALLERY_YOUTUBE_THUMBNAIL_PNG = encodeResponseGalleryPng(480, 270, (x, y) => {
  if (x > 200 && x < 280 && y > 100 && y < 170) return [220, 38, 38]
  const shade = Math.round(20 + (y / 270) * 40)
  return [shade, shade, shade + 10]
})

/** Drawn inline from a `data:` URI: a small red and white checker. */
export const RESPONSE_GALLERY_DATA_URI_PNG = encodeResponseGalleryPng(32, 32, (x, y) =>
  (Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0 ? [220, 38, 38] : [255, 255, 255])

/** The picture a Codex `imageGeneration` item left behind: a sunset gradient over hills. */
export const RESPONSE_GALLERY_GENERATED_IMAGE_PNG = encodeResponseGalleryPng(256, 256, (x, y) => {
  const hill = 190 + Math.round(18 * Math.sin(x / 22))
  if (y > hill) return [30, 64, 50]
  const t = y / 256
  return [Math.round(250 - 60 * t), Math.round(150 - 90 * t), Math.round(80 + 100 * t)]
})

/** A chart the agent wrote into the project (`rapoarte/grafic-vanzari.png`). */
export const RESPONSE_GALLERY_PRODUCED_CHART_PNG = barChart(400, 240, [
  { from: 40, to: 100, top: 150, color: [15, 118, 110] },
  { from: 130, to: 190, top: 90, color: [15, 118, 110] },
  { from: 220, to: 280, top: 60, color: [15, 118, 110] },
  { from: 310, to: 370, top: 30, color: [15, 118, 110] },
])

/** The id a generated image is kept under: the sha256 of its bytes. */
export const RESPONSE_GALLERY_GENERATED_IMAGE_ID = crypto
  .createHash("sha256")
  .update(RESPONSE_GALLERY_GENERATED_IMAGE_PNG)
  .digest("hex")

export const RESPONSE_GALLERY_DATA_URI = `data:image/png;base64,${RESPONSE_GALLERY_DATA_URI_PNG.toString("base64")}`

/**
 * An SVG `data:` image that tries to run script. It must never be drawn as an
 * image of the Studio (the answer-image policy admits raster data URIs only).
 */
export const RESPONSE_GALLERY_SVG_DATA_URI = `data:image/svg+xml;base64,${Buffer.from(
  "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"20\" height=\"20\" onload=\"window.__cvGalleryPwned='svg-data'\"><rect width=\"20\" height=\"20\" fill=\"#22c55e\"/></svg>",
).toString("base64")}`

/** The Chart.js address the html fixture names; answered by the stub below. */
export const RESPONSE_GALLERY_CHART_JS_URL = "https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js"

/**
 * Stand-in for Chart.js inside the sandboxed visual frame. It draws plain bars
 * from the dataset and leaves a marker the spec reads through the frame.
 */
export const RESPONSE_GALLERY_CHART_JS_STUB = [
  "(function () {",
  "  function Chart(target, config) {",
  "    var canvas = target && target.canvas ? target.canvas : target;",
  "    var context = canvas.getContext(\"2d\");",
  "    var values = (config && config.data && config.data.datasets && config.data.datasets[0] && config.data.datasets[0].data) || [];",
  "    var max = Math.max.apply(null, values.concat([1]));",
  "    var width = canvas.width / Math.max(values.length, 1);",
  "    context.fillStyle = \"#f8fafc\";",
  "    context.fillRect(0, 0, canvas.width, canvas.height);",
  "    for (var index = 0; index < values.length; index += 1) {",
  "      var barHeight = (values[index] / max) * (canvas.height - 20);",
  "      context.fillStyle = \"#0ea5e9\";",
  "      context.fillRect(index * width + 10, canvas.height - barHeight, width - 20, barHeight);",
  "    }",
  "    window.__cvGalleryChartDrawn = values.length;",
  "    document.documentElement.setAttribute(\"data-cv-gallery-chart\", \"drawn\");",
  "  }",
  "  window.Chart = Chart;",
  "})();",
].join("\n")

/**
 * Stand-in for the pinned mermaid build the diagram frame loads: it returns an
 * SVG carrying the source as text and the security level it was given, so the
 * spec can read both through the frame.
 */
export const RESPONSE_GALLERY_MERMAID_STUB = [
  "window.mermaid = {",
  "  initialize: function (config) { window.__cvGalleryMermaidConfig = config; },",
  "  render: function (id, source) {",
  "    var text = source.replace(/&/g, \"&amp;\").replace(/</g, \"&lt;\");",
  "    var level = (window.__cvGalleryMermaidConfig || {}).securityLevel;",
  "    return Promise.resolve({ svg: '<svg xmlns=\"http://www.w3.org/2000/svg\" aria-roledescription=\"flowchart-v2\" width=\"320\" height=\"120\" data-security=\"' + level + '\"><text x=\"10\" y=\"20\">' + text + '</text></svg>' });",
  "  }",
  "};",
].join("\n")
