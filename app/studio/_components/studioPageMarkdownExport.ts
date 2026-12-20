// "Save as Markdown" (Pages wave 1): the words and tables as a .md file; charts as PNG pictures beside it.
import { fileName, storeArchive } from "@/lib/desktop/codevalancheBoardExport.ts"
import { convertCodevalanchePageToMarkdown, type PageMarkdownFigure } from "@/lib/desktop/codevalanchePageMarkdown.ts"
import { download } from "./studioBoardFiles"

const MAX_SIDE = 4000

async function png(canvas: HTMLCanvasElement) {
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"))
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null
}

function draw(source: CanvasImageSource, width: number, height: number) {
  const scale = Math.min(2, MAX_SIDE / width, MAX_SIDE / height)
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const ctx = canvas.getContext("2d")
  if (!ctx) return null
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return canvas
}

/** One picture as PNG bytes. An SVG is drawn as an image, where none of its scripts run. */
async function figureBytes(figure: PageMarkdownFigure): Promise<Uint8Array | null> {
  const url = figure.kind === "raster" ? figure.dataUrl : URL.createObjectURL(new Blob([figure.svg], { type: "image/svg+xml" }))
  try {
    if (figure.kind === "raster" && /^data:image\/png;base64,/iu.test(url)) {
      const binary = atob(url.slice(url.indexOf(",") + 1))
      return Uint8Array.from(binary, c => c.charCodeAt(0))
    }
    const image = new Image()
    image.decoding = "async"
    image.src = url
    await image.decode()
    const width = figure.kind === "svg" ? figure.width : image.naturalWidth
    const height = figure.kind === "svg" ? figure.height : image.naturalHeight
    const canvas = width > 0 && height > 0 ? draw(image, width, height) : null
    return canvas ? await png(canvas) : null
  } catch { return null }
  finally { if (figure.kind === "svg") URL.revokeObjectURL(url) }
}

/** Builds the file(s) for a page; `html` is the page as drawn now, or its source. */
export async function buildPageMarkdownExport(title: string, html: string) {
  const parsed = new DOMParser().parseFromString(html, "text/html")
  const { markdown, figures } = convertCodevalanchePageToMarkdown(parsed, title)
  const base = fileName(title) || "page"
  const pictures: { name: string; data: Uint8Array }[] = []
  let text = markdown
  for (const figure of figures) {
    const data = await figureBytes(figure)
    const link = `](${figure.name})`
    if (data) pictures.push({ name: figure.name, data })
    // A picture that could not be drawn leaves its words, never a broken link.
    else text = text.split("\n").map(line => line.includes(link) ? line.replace(/!\[([^\]]*)\]\([^)]*\)/gu, (whole, alt: string) => whole.includes(link) ? alt : whole) : line).join("\n")
  }
  const md = new TextEncoder().encode(text)
  return pictures.length
    ? { name: base + ".zip", file: storeArchive([{ name: base + ".md", data: md }, ...pictures]), markdown: text, pictures: pictures.map(p => p.name) }
    : { name: base + ".md", file: new Blob([md], { type: "text/markdown;charset=utf-8" }), markdown: text, pictures: [] as string[] }
}

export async function exportPageMarkdown(title: string, html: string) {
  const result = await buildPageMarkdownExport(title, html)
  download(result.file, result.name)
}
