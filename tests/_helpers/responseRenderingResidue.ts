/**
 * KITCHEN LEFTOVERS: markdown an answer shows as text instead of rendering it.
 *
 * The response-combinations runner
 * (`tests/components/codevalanche-assistant-response-combinations-mounted.test.mts`)
 * mounts the real assistant markdown body for every generated answer in
 * `tests/_fixtures/response-gallery/responseCombinations.ts` and judges each
 * one in two steps:
 *
 *  - `collectResponseRenderingSnapshots` runs IN THE PAGE. It is
 *    self-contained (Playwright serialises its source), opens every disclosure
 *    and reads what a person sees: the visible text outside `pre`/`code` and
 *    KaTeX's hidden MathML copy, one line per block box and per `<br>`; the
 *    text inside code; every heading's level and computed font; how many
 *    elements match each selector the case expects; and what sticks out of the
 *    case's box.
 *  - `detectResponseRenderingResidue` runs in Node on that plain snapshot. It
 *    is pure, so every rule is unit-tested on hand-written snapshots
 *    (`tests/agents/codevalanche-response-rendering-residue.test.mts`).
 *
 * Text inside code is the code's own text and never a leftover. ANSI escapes
 * are one exception (a terminal block shows colours, never `[32m`); code the
 * source never wrote is the other: an answer drawn whole as a code block
 * hides every marker from the prose scan, so each code line must be a line
 * the source put in a fence or a code span (`readMarkdownCodeLines`).
 */

/** Syntax that is visible as characters. A case may declare one of these legitimate (`expect.allowed`). */
export const RESPONSE_SYNTAX_RESIDUE_KINDS = [
  "raw-ansi",
  "replacement-character",
  "raw-rule",
  "raw-fence",
  "raw-table",
  "raw-alert",
  "raw-task",
  "raw-heading-marker",
  "raw-quote-marker",
  "raw-image",
  "raw-footnote",
  "raw-link",
  "raw-html-tag",
  "raw-math-delimiter",
  "raw-tex-command",
  "raw-strong",
  "raw-strike",
  "raw-emphasis",
  "raw-backtick",
] as const

/** Failures of the rendering itself. No case may declare one of these legitimate. */
export const RESPONSE_RENDER_FAILURE_KINDS = [
  "markdown-in-code",
  "heading-levels-collapsed",
  "missing-structure",
  "overflow-360",
  "console-error",
  "exception",
] as const

export type ResponseSyntaxResidueKind = (typeof RESPONSE_SYNTAX_RESIDUE_KINDS)[number]
export type ResponseRenderFailureKind = (typeof RESPONSE_RENDER_FAILURE_KINDS)[number]
export type ResponseResidueKind = ResponseSyntaxResidueKind | ResponseRenderFailureKind

export const RESPONSE_RESIDUE_KINDS: readonly ResponseResidueKind[] = [...RESPONSE_SYNTAX_RESIDUE_KINDS, ...RESPONSE_RENDER_FAILURE_KINDS]

/** What one rendered case looks like to a reader, as the page measured it. */
export type ResponseRenderingCaseSnapshot = {
  id: string
  /** Visible text outside code and math source; a new line per block box and per `<br>`. */
  prose: string
  /** The text of every outermost `pre`/`code` element, joined by new lines. */
  code: string
  /** Headings the answer wrote (not the footnotes section's label), in document order. */
  headings: Array<{ level: number; font: string; text: string }>
  /** How many elements match each selector the case expects. */
  structure: Record<string, number>
  /** The case's box, and its outermost descendants that leave it without a scroll container of their own. */
  width: { scrollWidth: number; clientWidth: number; offenders: string[] }
}

export type ResponseRenderingError = { kind: "exception" | "console-error"; message: string }

export type ResponseRenderingSnapshot = ResponseRenderingCaseSnapshot & { errors: readonly ResponseRenderingError[] }

/** What a correct rendering of a case looks like. */
export type ResponseRenderingExpectation = {
  /** Syntax this case may legitimately show as text (a streaming cut shows its half-written marker). */
  allowed: readonly ResponseSyntaxResidueKind[]
  /** The distinct heading levels the source declares. */
  headingLevels: readonly number[]
  /** Selectors a correct rendering matches at least once. */
  structure: readonly string[]
  /** Every line the source itself puts in code (`readMarkdownCodeLines`). */
  codeLines: readonly string[]
}

export type ResponseRenderingFinding = {
  kind: ResponseResidueKind
  /** The first offending text, element or message, short enough for a report line. */
  sample: string
  /** How many times the kind was seen in the case. */
  count: number
}

type ResidueRule = { kind: ResponseSyntaxResidueKind; pattern: RegExp }

const ESCAPE = "\u001b"
// eslint-disable-next-line no-control-regex -- terminal escape sequences are exactly what this reads
const ANSI_SEQUENCE = /\u001b\[[0-9;]*[A-Za-z]/gu
// eslint-disable-next-line no-control-regex -- an escape the stream cut short at the end of its line
const ANSI_CUT_SHORT = /\u001b(?=\[?[0-9;]*$)/u

/**
 * The text a markdown source itself puts in code, trimmed: every line of its
 * fenced blocks (a fence the stream has not closed runs to the end) and every
 * code span, each also read with its ANSI escapes removed (a terminal block
 * shows the colours, not the escapes; an escape the stream cut short loses
 * only its escape character). Quote markers and indentation are dropped, so
 * a fence in a quote, a list item or a footnote counts too.
 */
export function readMarkdownCodeLines(markdown: string): string[] {
  const lines: string[] = []
  let fence: { character: string; length: number; quoted: boolean } | null = null
  for (const raw of markdown.replace(/\r\n?/gu, "\n").split("\n")) {
    const line = raw.replace(/^(?:\s*>)+/u, "").trim()
    if (fence) {
      const close = /^(`{3,}|~{3,})\s*$/u.exec(line)?.[1]
      if (close && close[0] === fence.character && close.length >= fence.length) fence = null
      // Only a fence opened in a quote loses a leading `>`: a top-level one keeps
      // it as its own text (npm prints "> app@1.0.0 test").
      else lines.push(fence.quoted ? line : raw.trim())
      continue
    }
    const open = /^(`{3,}|~{3,})/u.exec(line)?.[1]
    if (open) {
      fence = { character: open[0]!, length: open.length, quoted: /^\s*>/u.test(raw) }
      continue
    }
    for (const span of line.matchAll(/(`+)(.+?)\1(?!`)/gu)) lines.push(span[2]!.trim())
  }
  // In a table row, GFM unescapes `\|` even inside a code span: `\|` is drawn as "|".
  return [...new Set(lines.flatMap((line) => [line, line.replace(ANSI_SEQUENCE, "").replace(ANSI_CUT_SHORT, ""), line.replaceAll("\\|", "|")]))]
}

const TEX_COMMANDS = [
  "begin", "end", "frac", "dfrac", "tfrac", "sqrt", "int", "iint", "oint", "sum", "prod", "lim", "pi", "alpha", "beta",
  "gamma", "delta", "theta", "lambda", "mu", "sigma", "omega", "infty", "cdot", "cdots", "ldots", "times", "div", "pm",
  "le", "leq", "ge", "geq", "neq", "approx", "equiv", "mathbb", "mathbf", "mathrm", "text", "left", "right", "partial",
  "nabla", "quad", "qquad",
]

/**
 * Applied to every visible prose line in this order. A match is blanked out
 * (as many spaces) before the next rule runs, so one leftover is reported
 * once, under its most specific name: `***` is a rule, not two bolds;
 * `![a](b)` is an image, not a link; a table row with code in it is a table.
 * Line-start markers (`#`, `>`, `[ ]`) only claim the marker itself, so the
 * text after them is still read.
 */
const PROSE_RULES: readonly ResidueRule[] = [
  // eslint-disable-next-line no-control-regex -- the escape character itself is the leftover
  { kind: "raw-ansi", pattern: /\u001b|\[(?:\d{1,3};)*\d{1,3}m(?![a-z])/u },
  { kind: "replacement-character", pattern: /\uFFFD/u },
  { kind: "raw-rule", pattern: /^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/u },
  { kind: "raw-fence", pattern: /`{3,}|~{3,}/u },
  { kind: "raw-table", pattern: /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$|^\s*\|(?:[^|\n]*\|){2,}\s*$/u },
  { kind: "raw-alert", pattern: /\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/iu },
  { kind: "raw-task", pattern: /^\s*(?:[-*+]\s+|\d{1,3}[.)]\s+)?\[[ xX]\](?=\s+\S)/u },
  { kind: "raw-heading-marker", pattern: /^\s*#{1,6}(?=\s+\S)/u },
  { kind: "raw-quote-marker", pattern: /^\s*>(?=\s*\S)/u },
  { kind: "raw-image", pattern: /!\[[^\]\n]*\]\([^)\n]*\)?/u },
  { kind: "raw-footnote", pattern: /\[\^[^\]\s]+\]:?/u },
  { kind: "raw-link", pattern: /\[[^\]\n]+\]\((?:[a-z][a-z0-9+.-]*:|\/|#|\.)[^)\s]*\)?|<(?:https?|mailto):[^>\s]*>?/iu },
  { kind: "raw-html-tag", pattern: /<\/?(?:details|summary|kbd|sup|sub|br|svg)(?=[\s/>]|$)[^>\n]*>?/iu },
  { kind: "raw-math-delimiter", pattern: /\$\$|\\[()[\]]|(?:^|[^\\$\w])\$(?=[^\s$\d])[^$\n]*?[^\s$\\]\$(?!\d)/u },
  { kind: "raw-tex-command", pattern: new RegExp(`\\\\(?:${TEX_COMMANDS.join("|")})(?![A-Za-z])|[A-Za-z0-9)}]\\^(?:\\{|[A-Za-z0-9])|_\\{`, "u") },
  { kind: "raw-strong", pattern: /\*\*|__/u },
  { kind: "raw-strike", pattern: /~~/u },
  { kind: "raw-emphasis", pattern: /(?:^|[\s(„"'])([*_])(?=[^\s*_])[^*_\n]*?[^\s*_]\1(?=$|[\s).,;:!?”"'])/u },
  { kind: "raw-backtick", pattern: /`/u },
]

/** Inside code only escapes are wrong: everything else there is the code's own text. */
const CODE_RULES: readonly ResidueRule[] = PROSE_RULES.filter((rule) => rule.kind === "raw-ansi" || rule.kind === "replacement-character")

function excerpt(line: string, index: number, length: number): string {
  const start = Math.max(0, index - 24)
  const text = line.slice(start, index + length + 24).trim()
  return `${start > 0 ? "…" : ""}${text.length > 100 ? `${text.slice(0, 100)}…` : text}`
    .replaceAll(ESCAPE, "\\x1b")
}

function scanLines(text: string, rules: readonly ResidueRule[], seen: Map<ResponseResidueKind, ResponseRenderingFinding>): void {
  for (const original of text.split("\n")) {
    let line = original
    for (const rule of rules) {
      const global = new RegExp(rule.pattern.source, `${rule.pattern.flags}g`)
      let count = 0
      line = line.replace(global, (match: string, ...rest: unknown[]) => {
        const offset = rest.find((value): value is number => typeof value === "number") ?? 0
        if (count === 0 && !seen.has(rule.kind)) seen.set(rule.kind, { kind: rule.kind, sample: excerpt(original, offset, match.length), count: 0 })
        count += 1
        // Same length, so every later rule's offsets still point into `original`.
        return " ".repeat(match.length)
      })
      if (count > 0) seen.get(rule.kind)!.count += count
    }
  }
}

function detectCollapsedHeadings(snapshot: ResponseRenderingSnapshot, expectation: ResponseRenderingExpectation): ResponseRenderingFinding | null {
  const declared = new Set(expectation.headingLevels).size
  if (declared < 2) return null
  const levels = new Set(snapshot.headings.map((heading) => heading.level))
  const fonts = new Set(snapshot.headings.map((heading) => heading.font))
  if (levels.size >= declared && fonts.size >= declared) return null
  const tags = snapshot.headings.map((heading) => `h${heading.level}`).join(",") || "none"
  return {
    kind: "heading-levels-collapsed",
    sample: `${declared} levels written -> rendered ${tags}; ${fonts.size} distinct font(s): ${[...fonts].join(" | ")}`,
    count: 1,
  }
}

/**
 * Every leftover in one rendered case, one finding per kind, in the order of
 * `RESPONSE_RESIDUE_KINDS`. Kinds the case declares legitimate are dropped;
 * render failures (exceptions, overflow, collapsed headings) never are.
 */
export function detectResponseRenderingResidue(
  snapshot: ResponseRenderingSnapshot,
  expectation: ResponseRenderingExpectation,
): ResponseRenderingFinding[] {
  const seen = new Map<ResponseResidueKind, ResponseRenderingFinding>()
  scanLines(snapshot.prose, PROSE_RULES, seen)
  scanLines(snapshot.code, CODE_RULES, seen)
  const written = new Set(expectation.codeLines)
  const unwritten = snapshot.code.split("\n").map((line) => line.trim()).filter((line) => line && !written.has(line))
  if (unwritten.length) {
    seen.set("markdown-in-code", { kind: "markdown-in-code", sample: unwritten[0]!.slice(0, 100).replaceAll(ESCAPE, "\\x1b"), count: unwritten.length })
  }
  const collapsed = detectCollapsedHeadings(snapshot, expectation)
  if (collapsed) seen.set(collapsed.kind, collapsed)
  const missing = expectation.structure.filter((selector) => !snapshot.structure[selector])
  if (missing.length) seen.set("missing-structure", { kind: "missing-structure", sample: missing.join(" ; "), count: missing.length })
  const { scrollWidth, clientWidth, offenders } = snapshot.width
  if (scrollWidth > clientWidth + 1 || offenders.length) {
    seen.set("overflow-360", {
      kind: "overflow-360",
      sample: `${scrollWidth}px in ${clientWidth}px${offenders.length ? `: ${offenders.slice(0, 3).join(" ; ")}` : ""}`,
      count: Math.max(1, offenders.length),
    })
  }
  for (const error of snapshot.errors) {
    const existing = seen.get(error.kind)
    if (existing) existing.count += 1
    else seen.set(error.kind, { kind: error.kind, sample: error.message.slice(0, 200), count: 1 })
  }
  const allowed = new Set<ResponseResidueKind>(expectation.allowed)
  return RESPONSE_RESIDUE_KINDS.flatMap((kind) => {
    const finding = seen.get(kind)
    return finding && !allowed.has(kind) ? [finding] : []
  })
}

/**
 * IN THE PAGE: one snapshot per `[data-case-id]` element. Self-contained on
 * purpose -- Playwright sends this function's source to the page, so it may
 * not reach anything declared outside it.
 */
export function collectResponseRenderingSnapshots(input: { structureById: Record<string, readonly string[]> }): ResponseRenderingCaseSnapshot[] {
  // Not text a reader sees: code is judged separately, KaTeX's MathML copy and
  // screen-reader-only labels are visually hidden, frames are other documents.
  const SKIPPED = "pre, code, script, style, template, textarea, iframe, .katex-mathml, annotation, .sr-only"
  const displays = new Map<Element, string>()
  const displayOf = (element: Element): string => {
    let value = displays.get(element)
    if (value === undefined) {
      value = getComputedStyle(element).display
      displays.set(element, value)
    }
    return value
  }
  const blockOf = (element: Element, root: Element): Element => {
    for (let current: Element | null = element; current && current !== root; current = current.parentElement) {
      const display = displayOf(current)
      if (!display.startsWith("inline") && display !== "contents") return current
    }
    return root
  }
  const describe = (element: Element, rect: DOMRect): string => {
    const classes = typeof element.className === "string" ? element.className.trim().split(/\s+/u).filter(Boolean).slice(0, 2) : []
    const name = `${element.tagName.toLowerCase()}${classes.length ? `.${classes.join(".")}` : ""}`
    return `${name} [${Math.round(rect.left)}..${Math.round(rect.right)}] ${(element.textContent ?? "").trim().slice(0, 40)}`
  }

  return Array.from(document.querySelectorAll<HTMLElement>("[data-case-id]"), (root) => {
    const id = root.getAttribute("data-case-id") ?? ""
    for (const details of Array.from(root.querySelectorAll("details"))) details.open = true

    let prose = ""
    let lastBlock: Element | null = null
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => node.nodeType === Node.ELEMENT_NODE && (node as Element).matches(SKIPPED)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
    })
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if ((node as Element).tagName === "BR") prose += "\n"
        continue
      }
      const parent = node.parentElement
      const text = node.nodeValue ?? ""
      if (!parent || !text || !parent.checkVisibility({ checkVisibilityCSS: true })) continue
      const block = blockOf(parent, root)
      if (block !== lastBlock) {
        if (!text.trim()) continue
        prose += "\n"
        lastBlock = block
      }
      prose += text
    }

    const code = Array.from(root.querySelectorAll("pre, code"))
      .filter((element) => !element.parentElement?.closest("pre, code"))
      .map((element) => element.textContent ?? "")
      .join("\n")

    const headings = Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6"))
      // The footnotes section's own label, not a heading the answer wrote.
      .filter((heading) => !heading.parentElement?.matches("[data-footnotes], .footnotes"))
      .map((heading) => {
        const style = getComputedStyle(heading)
        return { level: Number(heading.tagName.slice(1)), font: `${style.fontSize} ${style.fontWeight}`, text: (heading.textContent ?? "").trim().slice(0, 60) }
      })

    const structure: Record<string, number> = {}
    for (const selector of input.structureById[id] ?? []) structure[selector] = root.querySelectorAll(selector).length

    // The outermost elements that leave the case's box on either side, or
    // whose own text runs past it (an unbreakable word in a heading). A
    // scroll or clip container owns whatever is inside it, so its subtree is
    // not searched: a wide table that scrolls in its own box is fine.
    const bound = root.getBoundingClientRect()
    const offenders: string[] = []
    const scan = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode: (node) => {
        const element = node as Element
        const rect = element.getBoundingClientRect()
        if (rect.width > 0 && (rect.right > bound.right + 1 || rect.left < bound.left - 1)) {
          offenders.push(describe(element, rect))
          return NodeFilter.FILTER_REJECT
        }
        const style = getComputedStyle(element)
        if (style.overflowX !== "visible") return NodeFilter.FILTER_REJECT
        const ownText = Array.from(element.childNodes).some((child) => child.nodeType === Node.TEXT_NODE && Boolean(child.nodeValue?.trim()))
        const reach = style.direction === "rtl" ? rect.right - element.scrollWidth < bound.left - 1 : rect.left + element.scrollWidth > bound.right + 1
        if (ownText && element.clientWidth > 0 && element.scrollWidth > element.clientWidth + 1 && reach) {
          offenders.push(`${describe(element, rect)} (text ${element.scrollWidth}px in ${element.clientWidth}px)`)
          return NodeFilter.FILTER_REJECT
        }
        return NodeFilter.FILTER_ACCEPT
      },
    })
    while (scan.nextNode()) { /* acceptNode records */ }

    return { id, prose, code, headings, structure, width: { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, offenders } }
  })
}
