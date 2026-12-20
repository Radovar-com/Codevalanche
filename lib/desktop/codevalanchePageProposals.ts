/**
 * An agent's revision of a page as separate proposals (Pages wave 2, Maintainer 14 Dec 2026): each change between
 * the version before and the agent's version is one proposal the person accepts or refuses. Refusing puts the
 * earlier bytes back in place of that change only; everything else stays exactly as the agent wrote it.
 *
 * Both versions are parsed with their source positions, never run. A change is found by walking both trees
 * together: children that are byte-for-byte the same (whitespace aside) are paired, and what lies between two
 * pairs is one change. One element that changed inside, with the same tag on both sides and several children,
 * is opened up, so a page rewritten in one place reads as that place and not as "the whole body changed".
 */
import { parse, parseFragment, type DefaultTreeAdapterTypes as Tree } from "parse5"

export type PageProposal = {
  /** Stable for the same pair of sources: the change's place in the agent's version. */
  id: string
  kind: "added" | "removed" | "changed"
  /** The words before and after, collapsed, for the person to read. */
  before: string
  after: string
  /** UTF-16 source offsets (for String.slice): what the agent's version holds, and what the earlier version held there. */
  next: { start: number; end: number }
  previous: { start: number; end: number }
}

const MAX_PROPOSALS = 200
const MAX_SNIPPET = 280
/** Elements read as one piece of text or one picture: a change inside them is one proposal for the whole. */
const WHOLE = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "td", "th", "caption", "figcaption", "dt", "dd", "summary", "label",
  "a", "button", "span", "strong", "em", "b", "i", "code", "pre", "blockquote", "svg", "canvas", "img", "select", "option", "script", "style", "title"])
type Child = Tree.ChildNode
type Parent = Tree.Element | Tree.Document | Tree.DocumentFragment | Tree.Template

const meaningful = (node: Child) => node.nodeName !== "#comment" && !(node.nodeName === "#text" && !(node as Tree.TextNode).value.trim())
const span = (node: Child) => node.sourceCodeLocation ? { start: node.sourceCodeLocation.startOffset, end: node.sourceCodeLocation.endOffset } : null
const isElement = (node: Child): node is Tree.Element => "tagName" in node
/** Children that have a place in the source; an element the parser implied (no <body> written) is opened up. */
const children = (node: Parent): Child[] => ("content" in node && node.nodeName === "template" ? (node as Tree.Template).content : node).childNodes
  .flatMap(child => isElement(child) && !child.sourceCodeLocation ? children(child) : [child]).filter(meaningful)

function textOf(node: Child): string {
  if (node.nodeName === "#text") return (node as Tree.TextNode).value
  if (!isElement(node) || ["script", "style", "template"].includes(node.tagName)) return ""
  return node.childNodes.map(textOf).join(" ")
}
const words = (nodes: Child[]) => {
  const text = nodes.map(textOf).join(" ").replace(/\s+/gu, " ").trim()
  return text.length > MAX_SNIPPET ? text.slice(0, MAX_SNIPPET - 1) + "…" : text
}

/** The longest run of pairs that are the same, by their normalized source. */
function pairs(a: string[], b: string[]) {
  // Keep identical edges even when the middle exceeds the quadratic comparison budget.
  let start = 0, end = 0
  const out: [number, number][] = []
  while (start < a.length && start < b.length && a[start] === b[start]) { out.push([start, start]); start++ }
  while (end < Math.min(a.length, b.length) - start && a[a.length - end - 1] === b[b.length - end - 1]) end++
  if (start + end < Math.min(a.length, b.length)) {
    for (const [i, j] of middlePairs(a.slice(start, a.length - end), b.slice(start, b.length - end))) out.push([i + start, j + start])
  }
  for (; end; end--) out.push([a.length - end, b.length - end])
  return out
}

function middlePairs(a: string[], b: string[]) {
  const n = a.length, m = b.length
  if (n * m > 4_000_000) return [] as [number, number][]
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
  const out: [number, number][] = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push([i, j]); i++; j++ }
    else if (table[i + 1]![j]! >= table[i]![j + 1]!) i++
    else j++
  }
  return out
}

// A title inside a button, link or list item belongs to the enclosing
// proposal. Restrict heading shortcuts to unambiguous flow containers.
const HEADING_CONTAINERS = new Set(["html", "body", "main", "section", "article", "div", "aside", "header", "footer", "nav", "form", "dialog"])
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"])

// Compare identical markup and plain, explicitly closed headings in one pass.
// A heading can change level without changing the nesting of the report.
// Anything nested, raw-text or ambiguous falls back to the full tree.
function simpleRevisions(a: string, b: string): PageProposal[] | null {
  const out: PageProposal[] = []
  const tag = /<(\/?[\w:-]+)(?:\s(?:[^<>"']|"[^"<>]*"|'[^'<>]*')*)?\/?>|<!doctype\s+html>/iy
  const parents: string[] = []
  let balanced = true
  let i = 0, j = 0, open = "", oldStart = 0, newStart = 0
  while (i < a.length && j < b.length) {
    const x = a.indexOf("<", i), y = b.indexOf("<", j)
    if (x < 0 || y < 0) break
    tag.lastIndex = x
    const match = tag.exec(a)
    if (!match) return null
    if (!b.startsWith(match[0], y)) {
      if (!balanced || !parents.every(tag => HEADING_CONTAINERS.has(tag))
        || a.slice(i, x) !== b.slice(j, y) || out.length >= MAX_PROPOSALS) return null
      const heading = /<(h[1-6])>([^<]*)<\/\1>/iy
      heading.lastIndex = x
      const left = heading.exec(a)
      if (!left) return null
      const previous = { start: x, end: heading.lastIndex }
      heading.lastIndex = y
      const right = heading.exec(b)
      if (!right) return null
      const next = { start: y, end: heading.lastIndex }
      out.push({ id: `${y}-${next.end}`, kind: "changed",
        before: words(parseFragment(left[2]!).childNodes), after: words(parseFragment(right[2]!).childNodes), next, previous })
      i = previous.end; j = next.end; open = ""
      continue
    }
    const name = match[1]?.toLowerCase() ?? ""
    if (name === "style" && !a.startsWith("</style>", a.indexOf("<", tag.lastIndex))) return null
    if (/^(script|template|textarea|plaintext|xmp|noscript|iframe|noembed|noframes|svg|math)$/u.test(name)) return null
    if (a.slice(i, x) !== b.slice(j, y)) {
      if (open === "style" || !WHOLE.has(open) || name !== "/" + open || out.length >= MAX_PROPOSALS) return null
      const next = { start: newStart, end: y + match[0].length }
      out.push({ id: `${next.start}-${next.end}`, kind: "changed", next, previous: { start: oldStart, end: tag.lastIndex },
        before: words(parseFragment(a.slice(i, x)).childNodes), after: words(parseFragment(b.slice(j, y)).childNodes) })
    }
    if (balanced && name) {
      if (name.startsWith("/")) balanced = parents.pop() === name.slice(1)
      else if (!VOID_TAGS.has(name)) parents.push(name)
    }
    oldStart = x; newStart = y; open = name
    i = tag.lastIndex; j = y + match[0].length
  }
  return out.length && a.slice(i) === b.slice(j) ? out : null
}

export function findCodevalanchePageProposals(previousSource: string, nextSource: string): PageProposal[] | null {
  if (previousSource === nextSource) return []
  const simple = simpleRevisions(previousSource, nextSource)
  if (simple) return simple
  const before = parse(previousSource, { sourceCodeLocationInfo: true })
  const after = parse(nextSource, { sourceCodeLocationInfo: true })
  const out: PageProposal[] = []
  const key = (source: string, node: Child) => { const s = span(node); return s ? source.slice(s.start, s.end).replace(/\s+/gu, " ").trim() : "" }

  // Where nothing was on one side, the change sits just before the next child on that side (or the parent's end).
  const at = (list: Child[], index: number, end: number) => index < list.length ? span(list[index]!)!.start : end
  function emit(a: Child[], b: Child[], i: number, mi: number, j: number, mj: number, oldEnd: number, nowEnd: number) {
    const removed = a.slice(i, mi), added = b.slice(j, mj)
    if (!removed.length && !added.length) return true
    const previous = removed.length ? { start: span(removed[0]!)!.start, end: span(removed.at(-1)!)!.end } : { start: at(a, mi, oldEnd), end: at(a, mi, oldEnd) }
    const next = added.length ? { start: span(added[0]!)!.start, end: span(added.at(-1)!)!.end } : { start: at(b, mj, nowEnd), end: at(b, mj, nowEnd) }
    out.push({ id: `${next.start}-${next.end}`, kind: !removed.length ? "added" : !added.length ? "removed" : "changed",
      before: words(removed), after: words(added), next, previous })
    return out.length <= MAX_PROPOSALS
  }

  /** Two runs that differ: elements of the same kind are paired so each reads as its own change. */
  function hunk(a: Child[], b: Child[], i: number, mi: number, j: number, mj: number, oldEnd: number, nowEnd: number): boolean {
    const tag = (node: Child) => isElement(node) ? node.tagName : "#text"
    const tags = pairs(a.slice(i, mi).map(tag), b.slice(j, mj).map(tag)).map(([x, y]) => [x + i, y + j] as [number, number])
    let x = i, y = j
    for (const [px, py] of tags) {
      if (!emit(a, b, x, px, y, py, oldEnd, nowEnd)) return false
      const o = a[px]!, w = b[py]!
      let opened = false
      if (isElement(o) && isElement(w) && !WHOLE.has(o.tagName) && children(o).some(isElement) && children(w).some(isElement)) {
        const oStart = o.sourceCodeLocation?.startTag, wStart = w.sourceCodeLocation?.startTag
        if (oStart && wStart && previousSource.slice(oStart.startOffset, oStart.endOffset) === nextSource.slice(wStart.startOffset, wStart.endOffset)) {
          const result = walk(o, w, o.sourceCodeLocation!.endTag?.startOffset ?? o.sourceCodeLocation!.endOffset,
            w.sourceCodeLocation!.endTag?.startOffset ?? w.sourceCodeLocation!.endOffset)
          if (result === "stop") return false
          opened = result
        }
      }
      if (!opened && !emit(a, b, px, px + 1, py, py + 1, oldEnd, nowEnd)) return false
      x = px + 1; y = py + 1
    }
    return emit(a, b, x, mi, y, mj, oldEnd, nowEnd)
  }

  function walk(old: Parent, now: Parent, oldEnd: number, nowEnd: number): boolean | "stop" {
    const a = children(old), b = children(now)
    if (a.some(node => !span(node)) || b.some(node => !span(node))) return false
    const ka = a.map(node => key(previousSource, node)), kb = b.map(node => key(nextSource, node))
    const matched = [...pairs(ka, kb), [a.length, b.length] as [number, number]]
    let i = 0, j = 0
    for (const [mi, mj] of matched) {
      if ((mi > i || mj > j) && !hunk(a, b, i, mi, j, mj, oldEnd, nowEnd)) return "stop"
      i = mi + 1; j = mj + 1
    }
    return true
  }

  if (walk(before, after, previousSource.length, nextSource.length) !== true) return null
  // Normalizing whitespace and ignoring comments can hide a formatting-only revision.
  if (!out.length) out.push({ id: `0-${nextSource.length}`, kind: "changed", next: { start: 0, end: nextSource.length },
    previous: { start: 0, end: previousSource.length }, before: words(children(before)), after: words(children(after)) })
  return out
}

/**
 * The page with the person's answers: the agent's version, where each refused proposal has the earlier
 * version's bytes back. Accepted and unanswered proposals keep the agent's bytes.
 */
export function applyCodevalanchePageProposals(previousSource: string, nextSource: string, proposals: readonly PageProposal[], refused: ReadonlySet<string>) {
  // A full refusal also restores trivia outside the individual ranges (comments, indentation, CRLF).
  if (proposals.length && proposals.every(p => refused.has(p.id))) return previousSource
  let result = nextSource
  for (const proposal of [...proposals].filter(p => refused.has(p.id)).sort((x, y) => y.next.start - x.next.start)) {
    result = result.slice(0, proposal.next.start) + previousSource.slice(proposal.previous.start, proposal.previous.end) + result.slice(proposal.next.end)
  }
  return result
}
