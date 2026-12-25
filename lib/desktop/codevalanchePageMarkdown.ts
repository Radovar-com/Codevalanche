/**
 * "Save as Markdown" for a published page (Pages wave 1, Maintainer 14 Dec 2026): the page's words and tables
 * become a .md file; its charts (a canvas the page drew, an inline SVG, a picture embedded in the page)
 * become numbered PNG pictures beside it, linked from the text where they stood.
 *
 * The input is the page as it is drawn now (or its source when no frame answers), parsed inertly: no script
 * of the page runs here. Pictures are returned as they are found; the caller turns them into PNG files.
 */

export type PageMarkdownFigure =
  /** A data: URL of a raster picture (a canvas the page drew, or an embedded image). */
  | { kind: "raster"; name: string; dataUrl: string; alt: string }
  /** An inline SVG, serialized, to be drawn into a PNG by the caller. */
  | { kind: "svg"; name: string; svg: string; width: number; height: number; alt: string }

export type PageMarkdown = { markdown: string; figures: PageMarkdownFigure[] }

const MAX_FIGURES = 60
const MAX_FIGURE_BYTES = 12 * 1024 * 1024
const SKIP = new Set(["script", "style", "noscript", "template", "head", "meta", "link", "button", "input", "select", "textarea", "iframe", "object", "embed", "dialog"])
const BLOCK = new Set(["p", "div", "section", "article", "main", "header", "footer", "aside", "nav", "figure", "figcaption", "form", "fieldset", "details", "summary", "address", "dl", "dt", "dd", "center"])

const collapse = (text: string) => text.replace(/\s+/gu, " ")
/** Characters Markdown would read as markup, escaped where they start a construct. */
const escapeInline = (text: string) => text.replace(/([\\`*_[\]<>|])/gu, "\\$1")
// encodeURIComponent leaves literal parentheses intact, which can close a Markdown destination.
const destination = (url: string) => url.replace(/[()\\<>\s|]/gu, c => c === "(" ? "%28" : c === ")" ? "%29" : encodeURIComponent(c))
const cell = (text: string) => text.replace(/\s*\n\s*/gu, " ").trim()

/** Figure files are numbered in the order they appear: figure-1.png, figure-2.png, ... */
export const pageMarkdownFigureName = (index: number) => `images/figure-${index}.png`

export function convertCodevalanchePageToMarkdown(document: Document, title: string): PageMarkdown {
  const figures: PageMarkdownFigure[] = []

  function figure(make: (name: string) => PageMarkdownFigure | null): string {
    if (figures.length >= MAX_FIGURES) return ""
    const found = make(pageMarkdownFigureName(figures.length + 1))
    if (!found) return ""
    figures.push(found)
    return `![${escapeInline(found.alt)}](${found.name})`
  }

  function svgFigure(svg: Element): string {
    const box = svg.getAttribute("viewBox")?.trim().split(/[\s,]+/u).map(Number)
    const width = Number.parseFloat(svg.getAttribute("width") ?? "") || (box?.length === 4 ? box[2]! : 0) || 800
    const height = Number.parseFloat(svg.getAttribute("height") ?? "") || (box?.length === 4 ? box[3]! : 0) || 450
    // A small icon beside a word is decoration, not a chart.
    if (width < 48 && height < 48) return ""
    const clone = svg.cloneNode(true) as Element
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
    if (!clone.getAttribute("width")) clone.setAttribute("width", String(width))
    if (!clone.getAttribute("height")) clone.setAttribute("height", String(height))
    const text = new XMLSerializer().serializeToString(clone)
    if (text.length > MAX_FIGURE_BYTES) return ""
    const alt = collapse(svg.getAttribute("aria-label") ?? svg.querySelector("title")?.textContent ?? "").trim()
    return figure(name => ({ kind: "svg", name, svg: text, width, height, alt }))
  }

  function imageFigure(img: Element): string {
    const src = img.getAttribute("src") ?? ""
    const alt = collapse(img.getAttribute("alt") ?? "").trim()
    if (/^data:image\/(?:png|jpeg|gif|webp);base64,/iu.test(src) && src.length <= MAX_FIGURE_BYTES) {
      return figure(name => ({ kind: "raster", name, dataUrl: src, alt }))
    }
    // A picture from the internet stays a link: the export never downloads anything.
    if (/^https:\/\//iu.test(src)) return `![${escapeInline(alt)}](${destination(src)})`
    return alt ? escapeInline(alt) : ""
  }

  function inline(node: Node): string {
    if (node.nodeType === 3) return escapeInline(collapse(node.textContent ?? ""))
    if (node.nodeType !== 1) return ""
    const el = node as Element
    const tag = el.localName
    if (SKIP.has(tag) || el.getAttribute("aria-hidden") === "true" && tag !== "svg") return ""
    if (tag === "br") return "  \n"
    if (tag === "img") return imageFigure(el)
    if (tag === "svg") return svgFigure(el)
    const inner = () => Array.from(el.childNodes, inline).join("")
    if (tag === "strong" || tag === "b") return wrap(inner(), "**")
    if (tag === "em" || tag === "i") return wrap(inner(), "*")
    if (tag === "s" || tag === "del") return wrap(inner(), "~~")
    // Markdown has no mark of its own for these, and without one 10<sup>6</sup> reads as 106.
    if (tag === "sup" || tag === "sub") return wrap(inner(), `<${tag}>`, `</${tag}>`)
    if (tag === "code") return "`" + (el.textContent ?? "").replace(/`/gu, "'") + "`"
    if (tag === "a") {
      const href = el.getAttribute("href") ?? ""
      const text = inner().trim()
      return /^(?:https?:|mailto:)/iu.test(href) && text ? `[${text}](${destination(href)})` : text
    }
    if (BLOCK.has(tag) || /^h[1-6]$/u.test(tag) || ["ul", "ol", "table", "pre", "blockquote", "hr"].includes(tag)) return " " + inner() + " "
    return inner()
  }

  function wrap(text: string, mark: string, end = mark) {
    const trimmed = text.trim()
    return trimmed ? `${mark}${trimmed}${end}` : ""
  }

  function list(el: Element, indent: string): string {
    const ordered = el.localName === "ol"
    let n = Number.parseInt(el.getAttribute("start") ?? "1", 10) || 1
    const lines: string[] = []
    for (const item of Array.from(el.children)) {
      if (item.localName !== "li") continue
      const prefix = ordered ? `${n++}. ` : "- "
      const nested: string[] = []
      const words = Array.from(item.childNodes).map(child => {
        if (child.nodeType === 1 && ["ul", "ol"].includes((child as Element).localName)) { nested.push(list(child as Element, indent + " ".repeat(prefix.length))); return "" }
        return inline(child)
      }).join("").trim()
      lines.push(indent + prefix + words)
      lines.push(...nested.filter(Boolean))
    }
    return lines.join("\n")
  }

  function table(el: Element): string {
    // Markdown has no joined cells: the places one covers stay empty, so every value keeps its own column.
    const covered: number[] = []
    const rows = Array.from(el.querySelectorAll("tr")).filter(row => row.closest("table") === el)
      .map(row => {
        const cells: string[] = []
        const skipCovered = () => { while (covered[cells.length]! > 0) { covered[cells.length]!--; cells.push("") } }
        for (const c of Array.from(row.children)) {
          if (c.localName !== "td" && c.localName !== "th") continue
          skipCovered()
          const { colSpan, rowSpan } = c as HTMLTableCellElement
          const words = cell(inline(c))
          for (let i = 0; i < colSpan; i++) { covered[cells.length] = rowSpan - 1; cells.push(i ? "" : words) }
        }
        skipCovered()
        return cells
      })
      .filter(row => row.length)
    if (!rows.length) return ""
    const width = Math.max(...rows.map(row => row.length))
    const pad = (row: string[]) => [...row, ...Array(width - row.length).fill("")]
    const caption = el.querySelector("caption")
    const head = pad(rows[0]!)
    const lines = [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.slice(1).map(row => `| ${pad(row).join(" | ")} |`)]
    return [caption ? `*${cell(inline(caption))}*` : "", lines.join("\n")].filter(Boolean).join("\n\n")
  }

  function blocks(node: Node, out: string[]) {
    if (node.nodeType === 3) {
      const text = escapeInline(collapse(node.textContent ?? "")).trim()
      if (text) out.push(text)
      return
    }
    if (node.nodeType !== 1) return
    const el = node as Element
    const tag = el.localName
    if (SKIP.has(tag)) return
    const heading = /^h([1-6])$/u.exec(tag)
    if (heading) { const text = inline(el).trim(); if (text) out.push(`${"#".repeat(Number(heading[1]))} ${text}`); return }
    if (tag === "ul" || tag === "ol") { const text = list(el, ""); if (text) out.push(text); return }
    if (tag === "table") { const text = table(el); if (text) out.push(text); return }
    if (tag === "pre") { const code = (el.textContent ?? "").replace(/\n$/u, ""); out.push("```\n" + code.replace(/```/gu, "``​`") + "\n```"); return }
    if (tag === "hr") { out.push("---"); return }
    if (tag === "blockquote") {
      const inner: string[] = []
      for (const child of Array.from(el.childNodes)) blocks(child, inner)
      if (inner.length) out.push(inner.join("\n\n").split("\n").map(line => "> " + line).join("\n"))
      return
    }
    if (tag === "svg" || tag === "img") { const text = inline(el); if (text) out.push(text); return }
    // A container of blocks is walked; a paragraph-like element is one block of inline text.
    const hasBlocks = Array.from(el.children).some(child => BLOCK.has(child.localName) || /^h[1-6]$/u.test(child.localName)
      || ["ul", "ol", "table", "pre", "blockquote", "hr", "svg", "img"].includes(child.localName) && !["p", "figcaption", "dt", "dd", "summary"].includes(tag))
    if (hasBlocks) { for (const child of Array.from(el.childNodes)) blocks(child, out); return }
    const text = inline(el).replace(/[ \t]+\n/gu, "  \n").replace(/ {2,}/gu, " ").trim()
    if (text) out.push(text)
  }

  const out: string[] = []
  const body = document.body ?? document.documentElement
  for (const child of Array.from(body.childNodes)) blocks(child, out)
  const name = collapse(title).trim()
  if (name && !/^# /u.test(out[0] ?? "")) out.unshift(`# ${escapeInline(name)}`)
  return { markdown: out.join("\n\n").replace(/\n{3,}/gu, "\n\n") + "\n", figures }
}
