import type { Mermaid } from "mermaid"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"

const MERMAID_MAX_SOURCE = 12_000
const MAX_SVG_BYTES = 1_000_000
const MAX_PIXELS = 4_000_000
const CACHE_ENTRIES = 40
let library: Promise<Mermaid> | undefined
let queue: Promise<unknown> = Promise.resolve()
let sequence = 0
const cache = new Map<string, Promise<string>>()

/** Global Mermaid configuration must not race between messages or themes. */
export function renderStudioMermaid(source: string, theme: "light" | "dark"): Promise<string> {
  // Extended shapes can fetch images before sanitization. Per-diagram configuration is untrusted too; it must not override the host's limits.
  if (!source.trim() || source.length > MERMAID_MAX_SOURCE || /%%\s*\{|^\s*---|@\s*\{|(?:^|;)\s*(?:properties|details)\s|url\s*\(/imu.test(source)) {
    return Promise.reject(new Error("diagram_limit"))
  }
  const definition = source.replace(/^\s*%%[^\n]*(?:\n|$)/gmu, "").trimStart()
  if (!/^(?:flowchart|graph|sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|gantt|pie|journey|gitGraph|mindmap|timeline|quadrantChart|requirementDiagram|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment)(?:\s|$)/u.test(definition)) {
    return Promise.reject(new Error("diagram_unsupported"))
  }
  const key = `${theme}:${source}`
  const hit = cache.get(key)
  if (hit) { cache.delete(key); cache.set(key, hit); return hit }
  const result = queue.then(async () => {
    library ??= import("mermaid").then(mod => mod.default).catch(error => { library = undefined; throw error })
    const mermaid = await library
    mermaid.initialize({
      startOnLoad: false, securityLevel: "strict", theme: theme === "dark" ? "dark" : "default",
      maxTextSize: MERMAID_MAX_SOURCE, maxEdges: 100, suppressErrorRendering: true,
      dompurifyConfig: {
        FORBID_TAGS: ["img", "image", "iframe", "object", "embed", "foreignObject", "script"],
        FORBID_ATTR: ["src", "srcset", "href", "xlink:href"],
      },
      htmlLabels: false, flowchart: { htmlLabels: false },
      secure: ["securityLevel", "startOnLoad", "maxTextSize", "maxEdges", "suppressErrorRendering", "htmlLabels", "flowchart", "theme", "dompurifyConfig"],
    })
    const host = document.createElement("div")
    host.style.cssText = "position:fixed;left:-10000px;top:0;width:1200px;visibility:hidden;pointer-events:none"
    host.inert = true
    document.body.append(host)
    try {
      const { svg } = await mermaid.render(`cv-diagram-${++sequence}`, source, host)
      if (svg.length > MAX_SVG_BYTES) throw new CodevalancheStudioError("diagram_limit")
      const { default: purify } = await import("dompurify")
      const clean = purify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ["a", "image", "foreignObject", "script", "animate", "set"], FORBID_ATTR: ["href", "xlink:href", "target"] })
      const doc = new DOMParser().parseFromString(clean, "image/svg+xml")
      const element = doc.documentElement
      const box = element.getAttribute("viewBox")?.split(/[\s,]+/u).map(Number)
      if (element.localName !== "svg" || !box || box.length !== 4 || box.some(n => !Number.isFinite(n)) || box[2]! <= 0 || box[3]! <= 0) throw new CodevalancheStudioError("diagram_size")
      const scale = Math.min(1, 4096 / box[2]!, 4096 / box[3]!, Math.sqrt(MAX_PIXELS / (box[2]! * box[3]!)))
      element.setAttribute("width", String(Math.max(1, Math.ceil(box[2]! * scale))))
      element.setAttribute("height", String(Math.max(1, Math.ceil(box[3]! * scale))))
      element.style.maxWidth = "100%"
      // Image decoding is an inert SVG context: no scripts, navigation, or external resources.
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(element))}`
    } finally { host.remove() }
  })
  queue = result.catch(() => undefined)
  cache.set(key, result)
  while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
  void result.catch(() => { if (cache.get(key) === result) cache.delete(key) })
  return result
}

export async function studioMermaidPng(source: string): Promise<Blob> {
  const image = new Image()
  image.src = source
  await image.decode()
  const canvas = document.createElement("canvas")
  canvas.width = image.naturalWidth
  canvas.height = image.naturalHeight
  if (!canvas.width || !canvas.height || canvas.width * canvas.height > MAX_PIXELS + 8192) throw new CodevalancheStudioError("diagram_size")
  const context = canvas.getContext("2d")
  if (!context) throw new CodevalancheStudioError("canvas_unavailable")
  context.drawImage(image, 0, 0)
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("png_unavailable")), "image/png"))
}
