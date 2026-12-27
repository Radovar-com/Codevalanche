import type { gfm } from "micromark-extension-gfm"
import { originalFlowSource, remarkCodevalancheAssistantMathLiterals } from "./chatMessageMarkdownLiterals.ts"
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
  /** Original text when the math pass supplied a length-preserving mask. */
  readonly literalSource?: string | null
}

export const CODEVALANCHE_ASSISTANT_ALERT_TYPES = ["note", "tip", "important", "warning", "caution"] as const
export type CodevalancheAssistantAlertType = (typeof CODEVALANCHE_ASSISTANT_ALERT_TYPES)[number]

const ALERT_MARKER = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\r?\n)?/iu
const INLINE_TAGS = new Set(["kbd", "sub", "sup"])
const FLOW_TAGS = new Set(["details", "summary"])
const ANY_TAG = /<(\/?)([A-Za-z][A-Za-z0-9-]*)\b([^<>]*)>|<!--[\s\S]*?-->/gu
const FLOW_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"])

type Parse = (markdown: string) => Root
type Extension = ReturnType<typeof gfm>
type Construct = Extract<NonNullable<Extension["flow"]>[number], { tokenize: unknown }>
type MarkdownStep = ReturnType<Construct["tokenize"]>

/** GitHub's heading slug, with every letter and mark of every script kept. */
export function slugifyCodevalancheAssistantHeading(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /gu, "-")
}

// Micromark expands a tab relative to the column before it. In a quote or
// list it may be shorter than four spaces. Keep these lines together for
// parseBlocks to read after stripping the container prefix.
const TAB = -2 // Micromark codes below TAB are CR, LF and CRLF.
const tabContinuation: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const next: MarkdownStep = code => {
      if (code === TAB) return ok(code)
      if (code === null || code > TAB) return nok(code)
      effects.enter("lineEnding")
      effects.consume(code)
      effects.exit("lineEnding")
      return next
    }
    return next
  },
}

// CommonMark raw HTML ends at the first blank line, even in the middle of
// a code fence. End a standalone disclosure header at its own line so the
// ordinary Markdown parser owns the code, its literal tags and its offsets.
const HEADER = /^(?:<details(?:[ \t][^<>]*)?>[ \t]*)?<summary(?:[ \t][^<>]*)?>.*<\/summary>[ \t]*$/iu
const BOUNDARY = /^<(?:details(?:[ \t][^<>]*)?|\/(?:details|summary))>[ \t]*$/iu
const disclosureLine: Construct = {
  concrete: true,
  tokenize(effects, ok, nok) {
    let first = true
    const finish: MarkdownStep = code => {
      effects.exit("htmlFlow")
      return ok(code)
    }
    const scan: MarkdownStep = code => {
      if (code !== null && code >= TAB) {
        effects.consume(code)
        return scan
      }
      const line = effects.exit("htmlFlowData")
      if (first) {
        const text = this.sliceSerialize(line)
        if (!HEADER.test(text) && !BOUNDARY.test(text)) return nok(code)
        if (line.start.column === 1 || /^<\/details>/iu.test(text)) return finish(code)
        first = false
      }
      return code === null ? finish(code) : effects.attempt(tabContinuation, start, finish)(code)
    }
    const start: MarkdownStep = code => {
      if (first) effects.enter("htmlFlow")
      effects.enter("htmlFlowData")
      return scan(code)
    }
    return start
  },
}
const disclosureSyntax: Extension = { flow: { 60: disclosureLine } } // <

type MarkdownProcessor = { parse?: (value: string) => unknown; data?: () => object }

export function remarkCodevalancheAssistantStructure(this: MarkdownProcessor | undefined, options: CodevalancheAssistantStructureOptions = {}) {
  const data: { micromarkExtensions?: Extension[] } | undefined = this?.data?.()
  if (data) (data.micromarkExtensions ??= []).push(disclosureSyntax)
  const parseMarkdown = this && typeof this.parse === "function" ? this.parse.bind(this) : null
  const parse: Parse | null = parseMarkdown ? (markdown) => parseMarkdown(markdown) as Root : null
  return (tree: Root, file?: { value: unknown }) => {
    const source = String(file?.value ?? "")
    const context: WalkContext = {
      parse, prefix: options.anchorPrefix ?? "", slugs: new Map(), source,
      definitions: [], references: new Set(),
    }
    if (!walk(tree, context, 0)) {
      // Keep plain text before later recursive passes have to visit the same depth.
      tree.children = [{ type: "paragraph", children: [{ type: "text", value: options.literalSource ?? source }] }]
    } else {
      for (const parent of context.definitions) showUnusedDefinitions(parent, context.references)
    }
    return tree
  }
}

type WalkContext = {
  parse: Parse | null
  prefix: string
  slugs: Map<string, number>
  source: string
  definitions: Parent[]
  references: Set<string>
}

const MAX_MARKDOWN_DEPTH = 128

function walk(node: Nodes, context: WalkContext, depth: number): boolean {
  if (depth >= MAX_MARKDOWN_DEPTH) return false
  if (node.type === "linkReference" || node.type === "imageReference") context.references.add("link:" + node.identifier)
  if (node.type === "footnoteReference") context.references.add("note:" + node.identifier)
  if (!("children" in node)) return true
  if (node.type === "table") repairTableRows(node, context)
  const parent = node as Parent
  if (parent.children.some((child) => child.type === "html")) {
    if (FLOW_PARENTS.has(parent.type) || isDetails(parent)) transformFlowHtml(parent, context)
    else parent.children = pairInlineHtml(parent.children as PhrasingContent[])
  }
  if (parent.children.some((child) => child.type === "blockquote")) splitAlerts(parent)
  if (parent.type === "heading") anchorHeading(parent as Heading, context)
  let hasDefinitions = false
  for (const child of parent.children) {
    if (child.type === "definition" || child.type === "footnoteDefinition") hasDefinitions = true
    if (!walk(child as Nodes, context, depth + 1)) return false
  }
  if (hasDefinitions) context.definitions.push(parent)
  return true
}

// References can precede or follow a definition. Keep used nodes for remark-rehype.
function showUnusedDefinitions(parent: Parent, references: Set<string>): void {
  const blocks = parent.children as RootContent[]
  for (let index = blocks.length - 1; index >= 0; index--) {
    const node = blocks[index]!
    if (node.type === "definition" && !references.has("link:" + node.identifier)) {
      const label = node.label ?? node.identifier
      const children: PhrasingContent[] = [{ type: "text", value: "[" + label + "]: " }]
      const address: Text = { type: "text", value: node.url }
      children.push(/^https?:\/\//iu.test(node.url) ? { type: "link", url: node.url, children: [address] } : address)
      if (node.title) children.push({ type: "text", value: ' "' + node.title + '"' })
      blocks[index] = { type: "paragraph", children }
    } else if (node.type === "footnoteDefinition" && !references.has("note:" + node.identifier)) {
      const label: Text = { type: "text", value: "[^" + (node.label ?? node.identifier) + "]: " }
      if (node.children[0]?.type === "paragraph") node.children[0].children.unshift(label)
      else node.children.unshift({ type: "paragraph", children: [label] })
      blocks.splice(index, 1, ...node.children)
    }
  }
}

function isDetails(node: Parent): boolean {
  return node.type === "blockquote" && node.data?.hName === "details"
}

// GFM splits on an unescaped pipe even in an inline code span. Only a
// surplus row needs a second look. Ask the same parser where the spans are
// outside table grammar, then use GFM's own escaped-pipe handling.
function repairTableRows(table: Extract<Nodes, { type: "table" }>, context: WalkContext): void {
  const width = table.children[0]?.children.length
  if (!width) return
  for (const row of table.children) {
    if (row.children.length <= width) continue
    const start = row.position?.start.offset
    const end = row.position?.end.offset
    if (context.parse && start !== undefined && end !== undefined) {
      const raw = context.source.slice(start, end)
      if (raw.includes("`")) {
        const input = "x " + raw
        const work: Nodes[] = [context.parse(input)]
        const chars = input.split("")
        let changed = false
        while (work.length) {
          const node = work.pop()!
          if ("children" in node) for (const child of node.children) work.push(child)
          if (node.type !== "inlineCode" || !node.position) continue
          for (let i = node.position.start.offset!; i < node.position.end.offset!; i++) {
            if (input[i] !== "|") continue
            let escapes = 0
            while (input[i - 1 - escapes] === "\\") escapes++
            if (escapes % 2 === 0) {
              chars[i] = "\\|"
              changed = true
            }
          }
        }
        if (changed) {
          const header = "| x ".repeat(width) + "|\n" + "| --- ".repeat(width) + "|\n"
          const parsed = context.parse(header + chars.slice(2).join("")).children[0]
          const repaired = parsed?.type === "table" ? parsed.children[1] : undefined
          if (repaired && repaired.children.length >= width && repaired.children.length < row.children.length) {
            row.children = stripPositions(repaired).children
          }
        }
      }
    }
    // Never let the HTML conversion silently discard a trailing value.
    const last = row.children[width - 1]!
    for (const extra of row.children.splice(width)) {
      last.children.push({ type: "text", value: " | " }, ...extra.children)
    }
  }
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
  | { kind: "text"; text: string; start: number }

// Same-line content and container tabs can still share a raw HTML node
// with the title. Mask only the code ranges in the tag lookup, never in the
// text handed to the renderer or copied by the reader.
function flowTagSource(value: string, parse: Parse | null): string {
  if (!parse || !/(?:`|~~~|\n(?: {4}|\t))/u.test(value) || !/<\/?(?:details|summary)\b/iu.test(value)) return value
  const probe = value.replace(/<\/summary>(?=\r?\n)/giu, tag => tag.slice(0, -1) + "\n").replaceAll("<", "x")
  const stack: Nodes[] = [parse(probe)]
  const chars = value.split("")
  while (stack.length) {
    const node = stack.pop()!
    if ("children" in node) for (const child of node.children) stack.push(child)
    if (node.type !== "code" && node.type !== "inlineCode") continue
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start !== undefined && end !== undefined) chars.fill(" ", start, end)
  }
  return chars.join("")
}

/**
 * The pieces of one raw HTML block, or null when it is not ours: it names
 * neither `details` nor `summary` and carries any tag outside the inline
 * subset (`<script>`, `<img>`, `<b>`, a comment...).
 */
function readFlowHtml(value: string, parse: Parse | null): FlowPiece[] | null {
  const pieces: FlowPiece[] = []
  let cursor = 0
  let hasFlowTag = false
  let onlySafeTags = true
  for (const match of flowTagSource(value, parse).matchAll(ANY_TAG)) {
    const name = match[2]?.toLowerCase()
    if (name && FLOW_TAGS.has(name)) {
      hasFlowTag = true
      if (match.index > cursor) pieces.push({ kind: "text", start: cursor, text: value.slice(cursor, match.index) })
      const closing = match[1] === "/"
      const raw = value.slice(match.index, match.index + match[0].length)
      pieces.push({ kind: name === "details" ? (closing ? "close" : "open") : (closing ? "summaryClose" : "summaryOpen"), raw })
      cursor = match.index + match[0].length
    } else if (!name || !(INLINE_TAGS.has(name) || name === "br")) {
      onlySafeTags = false
    }
  }
  if (!hasFlowTag && !onlySafeTags) return null
  if (!hasFlowTag) return [{ kind: "text", start: 0, text: value }]
  if (cursor < value.length) pieces.push({ kind: "text", start: cursor, text: value.slice(cursor) })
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

function parseBlocks(text: string, context: WalkContext, original?: string): RootContent[] {
  if (!text.trim()) return []
  if (!context.parse) return [{ type: "paragraph", children: rawPhrasing(text.trim()) }]
  // Leading indentation and trailing spaces are part of the command.
  // Padding on the tag's own line is not Markdown indentation.
  const pad = /^[ \t]*/u.exec(text)?.[0].length ?? 0
  const tree = context.parse(text.slice(pad))
  if (original && original !== text) {
    remarkCodevalancheAssistantMathLiterals.call({ parse: context.parse }, { source: original.slice(pad) })?.(tree)
  }
  const parsed = stripPositions(tree).children
  // A text piece that is itself only inline tags parses back to raw HTML:
  // draw it as a paragraph rather than handing the same block back.
  return parsed.map((node): RootContent => (node.type === "html" ? { type: "paragraph", children: rawPhrasing(node.value) } : node))
}

type DetailsFrame = { summary: PhrasingContent[] | null; children: RootContent[] }

function makeDetails(frame: DetailsFrame): Blockquote {
  const summary: Paragraph[] = frame.summary?.length
    ? [{ type: "paragraph", data: { hName: "summary", hProperties: {} }, children: frame.summary }]
    : []
  return { type: "blockquote", data: { hName: "details", hProperties: {} }, children: [...summary, ...(frame.children as Blockquote["children"])] }
}

function transformFlowHtml(parent: Parent, context: WalkContext): void {
  const root: RootContent[] = []
  const stack: DetailsFrame[] = []
  let pending: RootContent[] | null = null
  const target = () => (stack.length ? stack[stack.length - 1]!.children : root)
  const literal = (raw: string) => (pending ?? target()).push({ type: "html", value: raw } satisfies Html)
  const finishTitle = (closed: boolean) => {
    if (!pending) return
    const frame = stack[stack.length - 1]!
    const title: PhrasingContent[] = []
    // In a stopped or malformed summary only the leading paragraph is a title.
    // Lists, code, tables and everything after them belong to the body.
    let index = 0
    for (const block of pending) {
      if (block.type !== "paragraph" && block.type !== "heading") break
      if (title.length) title.push({ type: "text", value: " " })
      title.push(...block.children)
      index++
      if (!closed) break
    }
    frame.summary = title
    frame.children.push(...pending.slice(index))
    pending = null
  }
  for (const child of parent.children as RootContent[]) {
    const pieces = child.type === "html" ? readFlowHtml(child.value, context.parse) : null
    if (!pieces) {
      const destination = pending ?? target()
      destination.push(child)
      continue
    }
    const original = child.type === "html" ? originalFlowSource(child) : undefined
    for (const piece of pieces) {
      if (piece.kind === "text") {
        const destination = pending ?? target()
        destination.push(...parseBlocks(piece.text, context, original?.slice(piece.start, piece.start + piece.text.length)))
      } else if (piece.kind === "open") {
        finishTitle(false)
        stack.push({ summary: null, children: [] })
      } else if (piece.kind === "close") {
        finishTitle(false)
        if (stack.length) {
          const frame = stack.pop()!
          target().push(makeDetails(frame))
        } else {
          literal(piece.raw)
        }
      } else if (piece.kind === "summaryOpen") {
        if (pending) finishTitle(true)
        else if (stack.length && stack[stack.length - 1]!.summary === null) pending = []
        else literal(piece.raw)
      } else if (pending) {
        finishTitle(true)
      } else {
        literal(piece.raw)
      }
    }
  }
  finishTitle(false)
  // An unclosed `<details>` (a stopped run, or one still streaming) closes
  // where its container ends, as GitHub draws it.
  while (stack.length) {
    const frame = stack.pop()!
    target().push(makeDetails(frame))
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
