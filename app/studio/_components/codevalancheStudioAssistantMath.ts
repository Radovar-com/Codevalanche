"use client"

import { useEffect, useState, type ComponentProps } from "react"
import type ReactMarkdown from "react-markdown"
import type { Nodes, Paragraph, Root, RootContent } from "mdast"

type PluggableList = NonNullable<ComponentProps<typeof ReactMarkdown>["remarkPlugins"]>

/**
 * MATH IN AN ANSWER (owner, 13 Oct 2026): `$…$` inline, `$$…$$` and
 * `\[…\]` as display, `\(…\)` inline -- typeset with KaTeX, like the Claude
 * and Codex apps.
 *
 * remark-math alone would read "costă $5 și $10" as a formula: it pairs any two
 * dollars. So the source first goes through a LENGTH-PRESERVING pre-pass that
 * applies spacing rules plus boundaries for suffix prices and variable names.
 * The nearest dollar must close the pair. Every unpaired dollar becomes a
 * private-use placeholder. Code spans and fences are never touched.
 * `\(…\)` and `\[…\]` (outside code) become `$$…$$` of the same
 * length. A last remark pass puts every placeholder back as `$`, and lifts a
 * paragraph that is only one `$$…$$`/`\[…\]` formula to display math.
 * Because lengths never change, every source position the other passes read
 * still points at the same characters.
 *
 * remark-math, rehype-katex and KaTeX's stylesheet load lazily, like
 * remark-gfm, and only for a body that holds math; until they arrive the
 * original text renders unchanged. KaTeX runs with `trust: false` (no
 * `\href`, `\url`, `\includegraphics`, `\htmlClass`...), `strict: "ignore"`,
 * its default size and macro-expansion limits, and rehype-katex's own retry
 * with `throwOnError: false`, so a formula KaTeX cannot read is shown as its
 * source in a muted colour instead of breaking the message.
 */

const CODEVALANCHE_MATH_DOLLAR_PLACEHOLDER = ""
const PLACEHOLDER_PATTERN = //gu

export type CodevalancheAssistantMathPreparation = { markdown: string; hasMath: boolean }

function isSpace(character: string | undefined): boolean {
  return character === undefined || /\s/u.test(character)
}

/** Only a backtick run of exactly the opening length ends a code span. */
function codeSpan(text: string, start: number): { next: number; closed: boolean } {
  let open = start + 1
  while (text[open] === "`") open += 1
  let at = text.indexOf("`", open)
  while (at >= 0) {
    let end = at + 1
    while (text[end] === "`") end += 1
    if (end - at === open - start) return { next: end, closed: true }
    at = text.indexOf("`", end)
  }
  return { next: open, closed: false }
}

/** The index of the next unescaped `close` at or after `from`, not past a blank line. */
function findClosing(text: string, from: number, close: string): number {
  let index = from
  while (index < text.length) {
    const character = text[index]!
    if (character === "\\" && !close.startsWith("\\")) {
      index += 2
      continue
    }
    if (close === "$" && character === "`") {
      const span = codeSpan(text, index)
      if (span.closed) return -1
      index = span.next
      continue
    }
    if (character === "\n" && /^\n[ \t>]*\n/u.test(text.slice(index, index + 64))) return -1
    if (text.startsWith(close, index)) return index
    index += 1
  }
  return -1
}

// An astral digit takes two UTF-16 code units. Never split it at a dollar.
function followsNumber(text: string, index: number): boolean {
  return /\p{N}$/u.test(text.slice(Math.max(0, index - 2), index))
}

// Match the final amount separately from the prose between it and the
// opening dollar. Only a paired emphasis marker can wrap an amount or rate.
function closesProsePrice(text: string, start: number, end: number): boolean {
  if (!followsNumber(text, end)) return false
  const body = text.slice(start + 1, end)
  const first = /^(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})(?:\/[\p{L}\p{M}\d_.-]+)*(?=[\s,.:;])/u.exec(body)
    ?? /^\p{N}+(?:[.,]\p{N}+)?(?:\/\p{L}+)?(?=[\s,.:;])/u.exec(body)
  if (!first) return false
  const last = /[\s(](\*{1,2}|_{1,2})?\p{N}+(?:[.,]\p{N}+)*(?:[ \t]*[-–—][ \t]*\p{N}+(?:[.,]\p{N}+)*)?$/u.exec(body)
  if (!last) return false
  const marker = last[1] ?? ""
  const tail = text.slice(end + 1, end + 41)
  if (marker && !tail.replace(/^(?:\/[\p{L}\p{M}]+|(?:[ \t]+[\p{L}\p{M}]+){1,2})/u, "").startsWith(marker)) return false
  const suffix = tail.startsWith(marker) ? tail.slice(marker.length) : tail
  const rate = /^\/\p{L}/u.test(suffix)
  const between = body.slice(first[0].length, last.index)
  const shell = /^\{?[A-Z_][A-Z_0-9]+\}?(?:\/|$)/u.test(first[0])
  // A dash between the initial dollar and an amount can also mean subtraction.
  if (rate && between.trim() === "-") {
    return shell || /^\p{N}+(?:[.,]\p{N}+)?\/\p{L}{2,}$/u.test(first[0]) || (/^\p{N}/u.test(first[0]) &&
      /(?:^|\s)(?:price|cost|preț(?:ul)?)(?:\s+(?:is|este))?:?\s+$/iu.test(text.slice(Math.max(0, start - 32), start)))
  }
  if (rate && last[0].startsWith("(") && !between.trim()) return true
  const prose = rate && shell ? between.replace(/(\p{L})-(?=\p{L})|~\/[\p{L}\p{M}\d_./-]+|\p{Sc}(?=\p{N})/gu, "$1") : between
  const connector = shell && /\p{L}/u.test(between) && (rate || /^[ \t]+(?:\p{L}{2,}|\p{L}[ \t]+\p{L})/u.test(suffix))
  return /^[\s,.:;→–—'’\p{L}\p{M}\p{N}]+$/u.test(prose.replace(/\(([\p{L}\p{M} :]+)(?:\)|$)/gu, "$1"))
    && (connector || /\p{L}{2,}/u.test(between) || (rate && /[:→–—]/u.test(between)))
    && !/\b(?:mod|div|rem|xor|log|ln|sin|cos|tan|exp)\b/iu.test(between)
}

/** The pre-pass over prose (no fences inside): pairs or neutralises every dollar. */
function prepareProse(text: string): { text: string; hasMath: boolean } {
  const out = text.split("")
  let hasMath = false
  let index = 0
  while (index < text.length) {
    const character = text[index]!
    if (character === "`") {
      index = codeSpan(text, index).next
      continue
    }
    if (character === "\\") {
      const next = text[index + 1]
      if (next === "(" || next === "[") {
        const closer = next === "(" ? "\\)" : "\\]"
        const end = findClosing(text, index + 2, closer)
        const body = end >= 0 ? text.slice(index + 2, end) : ""
        const lineStart = /(?:^|\n)[ \t>]*$/u.test(text.slice(0, index))
        const looksLikeTex = /[\\^_{}=]/u.test(body) || (next === "[" && lineStart && /^[ \t]*(?:\n|$)/u.test(text.slice(end + 2)))
        if (end >= 0 && body.trim() && (next === "(" || looksLikeTex)) {
          out[index] = "$"
          out[index + 1] = "$"
          out[end] = "$"
          out[end + 1] = "$"
          hasMath = true
          index = end + 2
          continue
        }
      }
      index += 2
      continue
    }
    if (character !== "$") {
      index += 1
      continue
    }
    let run = 1
    while (text[index + run] === "$") run += 1
    if (run === 2) {
      const end = findClosing(text, index + 2, "$$")
      if (end >= 0 && text.slice(index + 2, end).trim() && text[end + 2] !== "$") {
        hasMath = true
        index = end + 2
        continue
      }
    } else if (run === 1 && !isSpace(text[index + 1]) && !followsNumber(text, index)) {
      // A suffix price cannot open math. A following variable name cannot close it.
      const end = findClosing(text, index + 1, "$")
      if (end >= 0 && text[end + 1] !== "$" && !isSpace(text[end - 1]) && !/[A-Za-z_0-9]/u.test(text[end + 1] ?? "")
        && !closesProsePrice(text, index, end)) {
        hasMath = true
        index = end + 1
        continue
      }
    }
    for (let offset = 0; offset < run; offset += 1) out[index + offset] = CODEVALANCHE_MATH_DOLLAR_PLACEHOLDER
    index += run
  }
  return { text: out.join(""), hasMath }
}

const FENCE_LINE = /^[ \t>]*(`{3,}|~{3,})(.*)$/u
/**
 * An opening fence may also follow list markers; a closing one never does. The space after a marker is one
 * character and then any more: two ways to read the same spaces doubled the time with every marker of a row.
 */
const FENCE_OPENING_LINE = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t][ \t>]*)*(`{3,}|~{3,})(.*)$/u

/**
 * The markdown remark-math should read, and whether it holds math at all.
 * Same length as the input, character for character outside the dollars and
 * TeX delimiters it rewrites.
 */
export function prepareCodevalancheAssistantMath(markdown: string): CodevalancheAssistantMathPreparation {
  if (!/[$]|\\[([]|[`~]{3,}\s*math/u.test(markdown)) return { markdown, hasMath: false }
  const lines = markdown.split(/(?<=\n)/u)
  const output: string[] = []
  let prose = ""
  let hasMath = false
  let fence: { marker: string; length: number } | null = null
  const flush = () => {
    if (!prose) return
    const prepared = prepareProse(prose)
    hasMath ||= prepared.hasMath
    output.push(prepared.text)
    prose = ""
  }
  for (const line of lines) {
    const content = line.replace(/\r?\n$/u, "")
    if (fence) {
      output.push(line)
      const match = FENCE_LINE.exec(content)
      if (match && match[1]![0] === fence.marker && match[1]!.length >= fence.length && !match[2]!.trim()) fence = null
      continue
    }
    const match = FENCE_OPENING_LINE.exec(content)
    if (match) {
      flush()
      fence = { marker: match[1]![0]!, length: match[1]!.length }
      if (/^\s*math\b/u.test(match[2]!)) hasMath = true
      output.push(line)
      continue
    }
    prose += line
  }
  flush()
  // No formula anywhere: the answer is parsed exactly as it was written.
  return hasMath ? { markdown: output.join(""), hasMath } : { markdown, hasMath: false }
}

export { remarkCodevalancheAssistantMathLiterals } from "./chatMessageMarkdownLiterals.ts"

function restoreNode(node: Nodes, source: string): void {
  if ("value" in node && typeof node.value === "string" && node.value.includes(CODEVALANCHE_MATH_DOLLAR_PLACEHOLDER)) {
    node.value = node.value.replace(PLACEHOLDER_PATTERN, "$")
  }
  for (const key of ["url", "title", "alt"] as const) {
    const value = (node as unknown as Record<string, unknown>)[key]
    if (typeof value === "string" && value.includes(CODEVALANCHE_MATH_DOLLAR_PLACEHOLDER)) {
      (node as unknown as Record<string, unknown>)[key] = value.replace(PLACEHOLDER_PATTERN, "$")
    }
  }
  if (!("children" in node)) return
  const children = node.children as RootContent[]
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]!
    const promoted = child.type === "paragraph" ? promoteDisplayParagraph(child, source) : null
    if (promoted) children[index] = promoted
    else restoreNode(child as Nodes, source)
  }
}

/** A paragraph that is nothing but one `$$…$$` or `\[…\]` formula is display math. */
function promoteDisplayParagraph(paragraph: Paragraph, source: string): RootContent | null {
  const content = paragraph.children.filter((child) => !(child.type === "text" && !child.value.trim()))
  const only = content.length === 1 ? content[0] : null
  if (!only || only.type !== "inlineMath") return null
  const start = only.position?.start.offset
  if (start === undefined) return null
  const opener = source.slice(start, start + 2)
  if (opener !== "$$" && opener !== "\\[") return null
  const value = only.value
  return {
    type: "math",
    value,
    data: {
      hName: "pre",
      hChildren: [{ type: "element", tagName: "code", properties: { className: ["language-math", "math-display"] }, children: [{ type: "text", value }] }],
    },
  }
}

/**
 * The last remark pass when math is on: every placeholder back to `$`, and
 * lone `$$…$$` paragraphs lifted to display math. `source` is the ORIGINAL
 * markdown (before the pre-pass), so a `\[` can still be told from a `$$`.
 */
export function remarkCodevalancheAssistantMathRestore(options: { source: string }) {
  return (tree: Root) => {
    restoreNode(tree, options.source)
    return tree
  }
}

const KATEX_OPTIONS = {
  trust: false,
  strict: "ignore",
  errorColor: "var(--cv-fg-muted)",
} as const

export type CodevalancheAssistantMathPlugins = { remark: PluggableList; rehype: PluggableList }

let cachedMathPlugins: CodevalancheAssistantMathPlugins | null = null
let pendingMathPlugins: Promise<CodevalancheAssistantMathPlugins> | null = null

function loadMathPlugins(): Promise<CodevalancheAssistantMathPlugins> {
  pendingMathPlugins ??= Promise.all([
    import("remark-math"),
    import("rehype-katex"),
    import("katex/dist/katex.min.css"),
  ]).then(([remarkMath, rehypeKatex]) => {
    cachedMathPlugins = {
      remark: [[remarkMath.default, { singleDollarTextMath: true }]],
      rehype: [[rehypeKatex.default, KATEX_OPTIONS]],
    }
    return cachedMathPlugins
  }).catch((error: unknown) => {
    pendingMathPlugins = null
    throw error
  })
  return pendingMathPlugins
}

/** The math plugins once loaded; asks for them only when a body holds math. */
export function useCodevalancheAssistantMathPlugins(needed: boolean): CodevalancheAssistantMathPlugins | null {
  const [plugins, setPlugins] = useState<CodevalancheAssistantMathPlugins | null>(cachedMathPlugins)
  useEffect(() => {
    if (!needed || plugins) return
    let active = true
    void loadMathPlugins().then((loaded) => {
      if (active) setPlugins(loaded)
    }, () => undefined)
    return () => {
      active = false
    }
  }, [needed, plugins])
  return plugins
}
