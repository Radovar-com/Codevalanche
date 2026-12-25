/**
 * Where a comment on a page belongs, and where it belongs again after the agent publishes a new version.
 *
 * The place never depends on the position of the element in the source text (mandate, vision item 4).
 * It is looked up in this order: the element's own `data-cv-anchor` (or the nearest ancestor's), the
 * quoted text with its neighbours, then the selector; the first and the last only while the text there is
 * still the one commented on. A thread whose place is gone is reported as lost, never dropped.
 *
 * The frame describes a version as a flat list of elements (`PageSnapshot`); this module is pure so the
 * same decision is made in the app, in tests and, later, for the agent tools.
 */

export const PAGE_ANCHOR_LIMITS = Object.freeze({ quote: 300, context: 40, elementText: 120, htmlExcerpt: 2000, selector: 512, anchorId: 120 })

export type PageAnchor = {
  version: number
  anchorId: string | null
  selector: string
  quote: string | null
  prefix: string | null
  suffix: string | null
  elementText: string | null
  htmlExcerpt: string
}

/** One element of a drawn version: its own anchor id (or the nearest ancestor's), a selector and its text. */
export type PageSnapshotElement = { anchorId: string | null; ownAnchor: boolean; selector: string; text: string }
export type PageSnapshot = { version: number; elements: readonly PageSnapshotElement[] }

export type PageAnchorPlace =
  | { found: true; by: "anchor" | "quote" | "selector"; element: number; range: { start: number; end: number } | null }
  | { found: false }

const collapse = (value: string) => value.replace(/\s+/gu, " ").trim()

/** Relocates a saved anchor in a (possibly newer) version of the page. */
export function relocatePageAnchor(anchor: PageAnchor, page: PageSnapshot): PageAnchorPlace {
  const quote = anchor.quote ? collapse(anchor.quote) : ""
  const was = collapse(anchor.elementText ?? "")
  const alike = (element: PageSnapshotElement) => similarity(was, collapse(element.text).slice(0, PAGE_ANCHOR_LIMITS.elementText)) >= 0.6
  if (anchor.anchorId) {
    const owner = page.elements.findIndex(element => element.ownAnchor && element.anchorId === anchor.anchorId)
    if (owner >= 0) {
      // The anchored block still exists; the quote is looked up inside it and its descendants first.
      const block = page.elements.map((element, index) => ({ element, index })).filter(({ element }) => element.anchorId === anchor.anchorId)
      const inside = quote ? bestQuote(anchor, block) : null
      if (inside) return { found: true, by: "anchor", element: inside.index, range: inside.range }
      // The commented element may be the block or a part of it. A picture has no text to compare.
      if (!was || block.some(({ element }) => alike(element))) return { found: true, by: "anchor", element: owner, range: null }
    }
  }
  if (quote) {
    const anywhere = bestQuote(anchor, page.elements.map((element, index) => ({ element, index })))
    if (anywhere) return { found: true, by: "quote", element: anywhere.index, range: anywhere.range }
  }
  const sameSelector = page.elements.findIndex(element => element.selector === anchor.selector)
  if (sameSelector >= 0) {
    const same = page.elements[sameSelector]!
    if (was ? alike(same) : !collapse(same.text)) return { found: true, by: "selector", element: sameSelector, range: null }
  }
  return { found: false }
}

type Candidate = { index: number; range: { start: number; end: number }; cost: number; context: number; depth: number }

/**
 * The deepest element that holds the quote, exactly or with a few changed characters (at most a fifth of the
 * quote). Ties go to the occurrence whose neighbouring text matches best, then to the shorter element.
 */
function bestQuote(anchor: PageAnchor, rows: readonly { element: PageSnapshotElement; index: number }[]): Candidate | null {
  const quote = collapse(anchor.quote ?? "")
  if (!quote) return null
  const budget = Math.floor(quote.length / 5)
  let best: Candidate | null = null
  for (const { element, index } of rows) {
    const text = collapse(element.text)
    if (text.length < quote.length - budget) continue
    for (const hit of occurrences(text, quote, budget)) {
      const context = contextScore(text, hit, anchor)
      const candidate = { index, range: { start: hit.start, end: hit.end }, cost: hit.cost, context, depth: -text.length }
      if (!best || better(candidate, best)) best = candidate
    }
  }
  return best
}

function better(a: Candidate, b: Candidate) {
  if (a.cost !== b.cost) return a.cost < b.cost
  if (a.context !== b.context) return a.context > b.context
  return a.depth > b.depth
}

/** Exact occurrences, or the best approximate ones (Sellers' edit-distance search) when none is exact. */
function occurrences(text: string, quote: string, budget: number): { start: number; end: number; cost: number }[] {
  const exact: { start: number; end: number; cost: number }[] = []
  for (let at = text.indexOf(quote); at >= 0 && exact.length < 32; at = text.indexOf(quote, at + 1)) exact.push({ start: at, end: at + quote.length, cost: 0 })
  if (exact.length || budget === 0 || text.length > 20_000) return exact
  const m = quote.length
  let previous = new Array<number>(m + 1)
  let previousStart = new Array<number>(m + 1)
  for (let i = 0; i <= m; i++) { previous[i] = i; previousStart[i] = 0 }
  let best: { start: number; end: number; cost: number } | null = null
  for (let j = 1; j <= text.length; j++) {
    const current = new Array<number>(m + 1)
    const currentStart = new Array<number>(m + 1)
    current[0] = 0
    currentStart[0] = j
    for (let i = 1; i <= m; i++) {
      const substitute = previous[i - 1]! + (quote[i - 1] === text[j - 1] ? 0 : 1)
      const insert = previous[i]! + 1
      const remove = current[i - 1]! + 1
      if (substitute <= insert && substitute <= remove) { current[i] = substitute; currentStart[i] = previousStart[i - 1]! }
      else if (insert <= remove) { current[i] = insert; currentStart[i] = previousStart[i]! }
      else { current[i] = remove; currentStart[i] = currentStart[i - 1]! }
    }
    if (current[m]! <= budget && (!best || current[m]! < best.cost)) best = { start: currentStart[m]!, end: j, cost: current[m]! }
    previous = current
    previousStart = currentStart
  }
  return best ? [best] : []
}

function contextScore(text: string, hit: { start: number; end: number }, anchor: PageAnchor) {
  const before = collapse(anchor.prefix ?? "")
  const after = collapse(anchor.suffix ?? "")
  const left = text.slice(Math.max(0, hit.start - before.length - 1), hit.start).trimEnd()
  const right = text.slice(hit.end, hit.end + after.length + 1).trimStart()
  return commonSuffix(left, before) + commonPrefix(right, after)
}

function commonPrefix(a: string, b: string) { let n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++; return n }
function commonSuffix(a: string, b: string) { let n = 0; while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++; return n }

/** Dice coefficient over character pairs, enough to tell "slightly edited" from "another element". */
function similarity(a: string, b: string) {
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return 0
  const pairs = new Map<string, number>()
  for (let i = 0; i < a.length - 1; i++) { const p = a.slice(i, i + 2); pairs.set(p, (pairs.get(p) ?? 0) + 1) }
  let shared = 0
  for (let i = 0; i < b.length - 1; i++) {
    const p = b.slice(i, i + 2)
    const left = pairs.get(p) ?? 0
    if (left > 0) { shared++; pairs.set(p, left - 1) }
  }
  return (2 * shared) / (a.length + b.length - 2)
}

/** Reads an anchor that came from the page frame or from disk: every field checked and cut to its limit. */
export function readPageAnchor(value: unknown): PageAnchor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const text = (field: unknown, limit: number) => typeof field === "string" ? field.slice(0, limit) : null
  if (typeof v.version !== "number" || !Number.isInteger(v.version) || v.version < 1) return null
  if (typeof v.selector !== "string" || !v.selector || v.selector.length > PAGE_ANCHOR_LIMITS.selector) return null
  if (v.anchorId !== null && v.anchorId !== undefined && (typeof v.anchorId !== "string" || v.anchorId.length > PAGE_ANCHOR_LIMITS.anchorId)) return null
  return {
    version: v.version,
    anchorId: (v.anchorId as string | null | undefined) || null,
    selector: v.selector,
    quote: text(v.quote, PAGE_ANCHOR_LIMITS.quote) || null,
    prefix: text(v.prefix, PAGE_ANCHOR_LIMITS.context) || null,
    suffix: text(v.suffix, PAGE_ANCHOR_LIMITS.context) || null,
    elementText: text(v.elementText, PAGE_ANCHOR_LIMITS.elementText) || null,
    htmlExcerpt: text(v.htmlExcerpt, PAGE_ANCHOR_LIMITS.htmlExcerpt) ?? "",
  }
}
