import type { Blockquote, Heading, Html, Nodes, Paragraph, Parent, PhrasingContent, Root, RootContent, Text } from "mdast"

/**
 * THE BLOCK STRUCTURE OF AN ANSWER THAT MARKDOWN ALONE DOES NOT DRAW
 * (owner, 13 Oct 2026: "like the Claude and Codex apps").
 *
 * 1. GITHUB ALERTS. `> [!NOTE]` (TIP, IMPORTANT, WARNING, CAUTION) marks its
 *    quote as a callout; the renderer draws the localized title. Alerts
 *    written with no blank line between them parse as ONE quote, so a marker
 *    at the start of any line inside a quote begins a new callout.
 *
 * 2. A SAFE SUBSET OF INLINE HTML, and nothing else: `<details>`/`<summary>`
 *    (a block that may wrap markdown, including the one-line form), `<kbd>`,
 *    `<sub>`, `<sup>` and `<br>`. Tags are paired here, in the syntax tree,
 *    into ordinary nodes whose element name is set with `data.hName` -- no
 *    attribute of the original tag survives, and no HTML is ever parsed as
 *    HTML. Every other tag (`<script>`, `<img onerror>`, `<b>`, an unpaired
 *    opener) stays a raw node, which the renderer shows as literal text.
 *
 * 3. HEADING ANCHORS. Every heading gets a GitHub-style slug (lower case,
 *    punctuation dropped, spaces to hyphens, Romanian diacritics kept,
 *    duplicates numbered) or the id a Pandoc `{#id}` suffix names. The DOM id
 *    is prefixed per message (ids repeat across answers); the bare slug rides
 *    along as `data-cv-anchor`, which is what a table of contents links to.
 *
 * Nodes this pass rewrites lose their source position, so the prose pass
 * after it reads their text as it is rather than re-slicing the source.
 */

export type CodevalancheAssistantStructureOptions = {
  /** Prepended to every heading id; unique to the message. */
  readonly anchorPrefix?: string
}

export const CODEVALANCHE_ASSISTANT_ALERT_TYPES = ["note", "tip", "important", "warning", "caution"] as const
export type CodevalancheAssistantAlertType = (typeof CODEVALANCHE_ASSISTANT_ALERT_TYPES)[number]

const ALERT_MARKER = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\r?\n)?/iu
const INLINE_TAGS = new Set(["kbd", "sub", "sup"])
const FLOW_TAGS = new Set(["details", "summary"])
const ANY_TAG = /<(\/?)([A-Za-z][A-Za-z0-9-]*)\b([^<>]*)>|<!--[\s\S]*?-->/gu
const FLOW_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"])

type Parse = (markdown: string) => Root

/** GitHub's heading slug, with every letter and mark of every script kept. */
export function slugifyCodevalancheAssistantHeading(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /gu, "-")
}

export function remarkCodevalancheAssistantStructure(this: { parse?: (value: string) => unknown } | undefined, options: CodevalancheAssistantStructureOptions = {}) {
  const parseMarkdown = this && typeof this.parse === "function" ? this.parse.bind(this) : null
  const parse: Parse | null = parseMarkdown ? (markdown) => stripPositions(parseMarkdown(markdown) as Root) : null
  return (tree: Root) => {
    const slugs = new Map<string, number>()
    walk(tree, { parse, prefix: options.anchorPrefix ?? "", slugs })
    return tree
  }
}

type WalkContext = { parse: Parse | null; prefix: string; slugs: Map<string, number> }

function walk(node: Nodes, context: WalkContext): void {
  if (!("children" in node)) return
  const parent = node as Parent
  if (parent.children.some((child) => child.type === "html")) {
    if (FLOW_PARENTS.has(parent.type) || isDetails(parent)) transformFlowHtml(parent, context)
    else parent.children = pairInlineHtml(parent.children as PhrasingContent[])
  }
  if (parent.children.some((child) => child.type === "blockquote")) splitAlerts(parent)
  if (parent.type === "heading") anchorHeading(parent as Heading, context)
  for (const child of parent.children) walk(child as Nodes, context)
}

function isDetails(node: Parent): boolean {
  return node.type === "blockquote" && node.data?.hName === "details"
}

function stripPositions<T extends Nodes>(node: T): T {
  delete node.position
  if ("children" in node) for (const child of node.children) stripPositions(child as Nodes)
  return node
}

// ── inline html ───────────────────────────────────────────────────────────

type InlineTag = { name: string; closing: boolean }

function readInlineTag(node: PhrasingContent): InlineTag | "break" | null {
  if (node.type !== "html") return null
  const value = node.value.trim()
  if (/^<br\s*\/?>$/iu.test(value)) return "break"
  const match = /^<(\/?)(kbd|sub|sup)(?:\s[^<>]*)?>$/iu.exec(value)
  if (!match || (match[1] && /\s/u.test(value.slice(2, -1).trim()))) return null
  return { name: match[2]!.toLowerCase(), closing: match[1] === "/" }
}

/**
 * Pairs `<kbd>`/`<sub>`/`<sup>` with their closers among one parent's
 * children. An opener without a closer, a closer without an opener, and
 * every other tag stay raw (shown literally).
 */
/**
 * `<br>` as a bare `br` element. An mdast `break` would add a newline after
 * it, which a paragraph that keeps its newlines would draw as a blank line.
 */
function htmlLineBreak(): PhrasingContent {
  return { type: "emphasis", data: { hName: "br" }, children: [] }
}

function isLineBreak(node: PhrasingContent): boolean {
  return node.type === "break" || (node.type === "emphasis" && node.data?.hName === "br")
}

function pairInlineHtml(children: PhrasingContent[]): PhrasingContent[] {
  type Frame = { name: string | null; opener: PhrasingContent | null; children: PhrasingContent[] }
  const stack: Frame[] = [{ name: null, opener: null, children: [] }]
  const flattenTop = () => {
    const frame = stack.pop()!
    const parent = stack[stack.length - 1]!
    parent.children.push(frame.opener!, ...frame.children)
  }
  let afterBreak = false
  for (const child of children) {
    // `a<br>` + newline + `b` is ONE line break, as on GitHub: the paragraph
    // keeps its newlines visible, so the source's own newline after the tag goes.
    if (afterBreak && child.type === "text") {
      child.value = child.value.replace(/^\r?\n/u, "")
      afterBreak = false
      if (!child.value) continue
    }
    afterBreak = false
    const tag = readInlineTag(child)
    if (tag === "break") {
      stack[stack.length - 1]!.children.push(htmlLineBreak())
      afterBreak = true
      continue
    }
    if (tag && !tag.closing) {
      stack.push({ name: tag.name, opener: child, children: [] })
      continue
    }
    if (tag && tag.closing) {
      const depth = stack.findLastIndex((frame) => frame.name === tag.name)
      if (depth > 0) {
        while (stack.length - 1 > depth) flattenTop()
        const frame = stack.pop()!
        stack[stack.length - 1]!.children.push({ type: "emphasis", data: { hName: tag.name, hProperties: {} }, children: frame.children })
        continue
      }
    }
    stack[stack.length - 1]!.children.push(child)
  }
  while (stack.length > 1) flattenTop()
  return stack[0]!.children
}

// ── block html: <details> / <summary> ─────────────────────────────────────

type FlowPiece =
  | { kind: "open" | "close" | "summaryOpen" | "summaryClose"; raw: string }
  | { kind: "text"; text: string }

/**
 * The pieces of one raw HTML block, or null when it is not ours: it names
 * neither `details` nor `summary` and carries any tag outside the inline
 * subset (`<script>`, `<img>`, `<b>`, a comment...).
 */
function readFlowHtml(value: string): FlowPiece[] | null {
  const pieces: FlowPiece[] = []
  let cursor = 0
  let hasFlowTag = false
  let onlySafeTags = true
  for (const match of value.matchAll(ANY_TAG)) {
    const name = match[2]?.toLowerCase()
    if (name && FLOW_TAGS.has(name)) {
      hasFlowTag = true
      if (match.index > cursor) pieces.push({ kind: "text", text: value.slice(cursor, match.index) })
      const closing = match[1] === "/"
      pieces.push({ kind: name === "details" ? (closing ? "close" : "open") : (closing ? "summaryClose" : "summaryOpen"), raw: match[0] })
      cursor = match.index + match[0].length
    } else if (!name || !(INLINE_TAGS.has(name) || name === "br")) {
      onlySafeTags = false
    }
  }
  if (!hasFlowTag && !onlySafeTags) return null
  if (!hasFlowTag) return [{ kind: "text", text: value }]
  if (cursor < value.length) pieces.push({ kind: "text", text: value.slice(cursor) })
  return pieces
}

/** A raw run of text and inline tags, as phrasing the pairing pass can read. */
function rawPhrasing(text: string): PhrasingContent[] {
  const children: PhrasingContent[] = []
  let cursor = 0
  for (const match of text.matchAll(ANY_TAG)) {
    if (match.index > cursor) children.push({ type: "text", value: text.slice(cursor, match.index) })
    children.push({ type: "html", value: match[0] })
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) children.push({ type: "text", value: text.slice(cursor) })
  return children
}

function parseBlocks(text: string, context: WalkContext): RootContent[] {
  if (!text.trim()) return []
  if (!context.parse) return [{ type: "paragraph", children: rawPhrasing(text.trim()) }]
  const parsed = context.parse(text.trim()).children
  // A text piece that is itself only inline tags parses back to raw HTML:
  // draw it as a paragraph rather than handing the same block back.
  return parsed.map((node): RootContent => (node.type === "html" ? { type: "paragraph", children: rawPhrasing(node.value) } : node))
}

function parsePhrasing(text: string, context: WalkContext): PhrasingContent[] {
  const blocks = parseBlocks(text, context)
  const children: PhrasingContent[] = []
  for (const block of blocks) {
    if (children.length) children.push({ type: "text", value: " " })
    if (block.type === "paragraph" || block.type === "heading") children.push(...block.children)
    else if ("value" in block && typeof block.value === "string") children.push({ type: "text", value: block.value })
  }
  return children
}

type DetailsFrame = { summary: string | null; children: RootContent[] }

function makeDetails(frame: DetailsFrame, context: WalkContext): Blockquote {
  const summary: Paragraph[] = frame.summary !== null && frame.summary.trim()
    ? [{ type: "paragraph", data: { hName: "summary", hProperties: {} }, children: parsePhrasing(frame.summary, context) }]
    : []
  return { type: "blockquote", data: { hName: "details", hProperties: {} }, children: [...summary, ...(frame.children as Blockquote["children"])] }
}

function transformFlowHtml(parent: Parent, context: WalkContext): void {
  const root: RootContent[] = []
  const stack: DetailsFrame[] = []
  let summaryText: string | null = null
  const target = () => (stack.length ? stack[stack.length - 1]!.children : root)
  const literal = (raw: string) => target().push({ type: "html", value: raw } satisfies Html)
  for (const child of parent.children as RootContent[]) {
    const pieces = child.type === "html" ? readFlowHtml(child.value) : null
    if (!pieces) {
      if (summaryText !== null) summaryText += child.type === "html" ? child.value : ""
      else target().push(child)
      continue
    }
    for (const piece of pieces) {
      if (piece.kind === "text") {
        if (summaryText !== null) summaryText += piece.text
        else target().push(...parseBlocks(piece.text, context))
      } else if (piece.kind === "open") {
        stack.push({ summary: null, children: [] })
      } else if (piece.kind === "close") {
        if (summaryText !== null && stack.length) {
          stack[stack.length - 1]!.summary = summaryText
          summaryText = null
        }
        if (stack.length) {
          const frame = stack.pop()!
          target().push(makeDetails(frame, context))
        } else {
          literal(piece.raw)
        }
      } else if (piece.kind === "summaryOpen") {
        if (stack.length && stack[stack.length - 1]!.summary === null) summaryText = ""
        else literal(piece.raw)
      } else if (summaryText !== null) {
        stack[stack.length - 1]!.summary = summaryText
        summaryText = null
      } else {
        literal(piece.raw)
      }
    }
  }
  if (summaryText !== null && stack.length) stack[stack.length - 1]!.summary = summaryText
  // An unclosed `<details>` (a stopped run, or one still streaming) closes
  // where its container ends, as GitHub draws it.
  while (stack.length) {
    const frame = stack.pop()!
    target().push(makeDetails(frame, context))
  }
  parent.children = root as Parent["children"]
}

// ── alerts ────────────────────────────────────────────────────────────────

type AlertSegment = { type: CodevalancheAssistantAlertType | null; children: Blockquote["children"] }

/**
 * Splits one paragraph at every alert marker that starts a line. Returns null
 * when the paragraph holds none.
 */
function splitParagraphAtMarkers(paragraph: Paragraph): { before: PhrasingContent[]; alerts: { type: CodevalancheAssistantAlertType; children: PhrasingContent[] }[] } | null {
  const before: PhrasingContent[] = []
  const alerts: { type: CodevalancheAssistantAlertType; children: PhrasingContent[] }[] = []
  let current = before
  let atLineStart = true
  let found = false
  for (const child of paragraph.children) {
    if (child.type !== "text") {
      current.push(child)
      atLineStart = isLineBreak(child)
      continue
    }
    let rest = child.value
    let segmentText = ""
    let lineStart = atLineStart
    while (rest.length) {
      const match = lineStart ? ALERT_MARKER.exec(rest) : null
      if (match) {
        found = true
        if (segmentText) current.push({ type: "text", value: segmentText.replace(/\r?\n$/u, "") })
        segmentText = ""
        trimTrailingNewline(current)
        current = []
        alerts.push({ type: match[1]!.toLowerCase() as CodevalancheAssistantAlertType, children: current })
        rest = rest.slice(match[0].length)
        lineStart = match[0].endsWith("\n")
        continue
      }
      const newline = rest.indexOf("\n")
      const take = newline < 0 ? rest.length : newline + 1
      segmentText += rest.slice(0, take)
      rest = rest.slice(take)
      lineStart = newline >= 0
    }
    if (segmentText) current.push(found ? { type: "text", value: segmentText } : child)
    atLineStart = lineStart
  }
  if (!found) return null
  for (const alert of alerts) trimTrailingNewline(alert.children)
  return { before, alerts }
}

function trimTrailingNewline(children: PhrasingContent[]): void {
  const last = children[children.length - 1]
  if (last?.type === "text") {
    last.value = last.value.replace(/\r?\n$/u, "")
    if (!last.value) children.pop()
  } else if (last && isLineBreak(last)) {
    children.pop()
  }
}

function splitAlerts(parent: Parent): void {
  const next: Parent["children"] = []
  for (const child of parent.children) {
    if (child.type !== "blockquote" || child.data?.hName) {
      next.push(child)
      continue
    }
    const segments: AlertSegment[] = [{ type: null, children: [] }]
    for (const block of child.children) {
      const split = block.type === "paragraph" ? splitParagraphAtMarkers(block) : null
      if (!split) {
        segments[segments.length - 1]!.children.push(block)
        continue
      }
      if (split.before.length) segments[segments.length - 1]!.children.push({ type: "paragraph", children: split.before })
      for (const alert of split.alerts) {
        segments.push({ type: alert.type, children: alert.children.length ? [{ type: "paragraph", children: alert.children }] : [] })
      }
    }
    if (segments.length === 1) {
      next.push(child)
      continue
    }
    for (const segment of segments) {
      if (segment.type === null && segment.children.length === 0) continue
      next.push({
        type: "blockquote",
        data: segment.type ? { hProperties: { dataCvAlert: segment.type } } : undefined,
        children: segment.children,
      })
    }
  }
  parent.children = next
}

// ── headings ──────────────────────────────────────────────────────────────

function textOf(node: Nodes): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value
  if ("children" in node) return node.children.map((child) => textOf(child as Nodes)).join("")
  if ("value" in node && node.type !== "html" && typeof node.value === "string") return node.value
  return ""
}

function anchorHeading(heading: Heading, context: WalkContext): void {
  let slug: string | null = null
  const last = heading.children[heading.children.length - 1]
  if (last?.type === "text") {
    const attribute = /\s*\{#([^\s{}]+)\}\s*$/u.exec(last.value)
    if (attribute) {
      slug = attribute[1]!
      ;(last as Text).value = last.value.slice(0, attribute.index)
      delete last.position
    }
  }
  if (slug === null) {
    const base = slugifyCodevalancheAssistantHeading(textOf(heading)) || "section"
    let seen = context.slugs.get(base) ?? 0
    slug = seen ? `${base}-${seen}` : base
    // A generated suffix may already be another heading's natural slug.
    while (context.slugs.has(slug)) {
      seen += 1
      slug = `${base}-${seen}`
    }
    context.slugs.set(base, seen + 1)
    context.slugs.set(slug, 1)
  }
  heading.data = { ...heading.data, hProperties: { ...heading.data?.hProperties, id: `${context.prefix}${slug}`, dataCvAnchor: slug } }
}

type HastNode = { type: string; properties?: Record<string, unknown>; children?: HastNode[] }

/**
 * remark-rehype names the footnotes' hidden label `footnote-label` in every
 * message, and every reference points at it. With two answers that cite, the
 * id would repeat on the page and a reference could be described by another
 * message's label; this rehype pass makes the label the message's own.
 */
export function rehypeCodevalancheAssistantFootnoteLabel(options: CodevalancheAssistantStructureOptions = {}) {
  const id = `${options.anchorPrefix ?? ""}footnote-label`
  return (tree: HastNode) => {
    if (id === "footnote-label") return tree
    const pending: HastNode[] = [tree]
    while (pending.length) {
      const node = pending.pop()!
      const properties = node.properties
      if (properties?.id === "footnote-label") properties.id = id
      const describedBy = properties?.ariaDescribedBy
      if (Array.isArray(describedBy) && describedBy.includes("footnote-label")) {
        properties!.ariaDescribedBy = describedBy.map((value) => (value === "footnote-label" ? id : value))
      }
      if (node.children) pending.push(...node.children)
    }
    return tree
  }
}
