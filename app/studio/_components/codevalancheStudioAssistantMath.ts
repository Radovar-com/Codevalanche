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

/** The index of the next unescaped `close` at or after `from`, not past a blank line. */
function findClosing(text: string, from: number, close: string): number {
  let index = from
  while (index < text.length) {
    const character = text[index]!
    if (character === "\\" && !close.startsWith("\\")) {
      index += 2
      continue
    }
    if (character === "\n" && /^\n[ \t>]*\n/u.test(text.slice(index, index + 64))) return -1
    if (text.startsWith(close, index)) return index
    index += 1
  }
  return -1
}

/** The pre-pass over prose (no fences inside): pairs or neutralises every dollar. */
function prepareProse(text: string): { text: string; hasMath: boolean } {
  const out = text.split("")
  let hasMath = false
  let index = 0
  while (index < text.length) {
    const character = text[index]!
    if (character === "`") {
      let run = 1
      while (text[index + run] === "`") run += 1
      const fence = "`".repeat(run)
      let close = text.indexOf(fence, index + run)
      while (close >= 0 && text[close + run] === "`") close = text.indexOf(fence, close + run + 1)
      index = close >= 0 ? close + run : index + run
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
    } else if (run === 1 && !isSpace(text[index + 1]) && !/\p{N}/u.test(text[index - 1] ?? "")) {
      // A suffix price cannot open math. A following variable name cannot close it.
      const end = findClosing(text, index + 1, "$")
      if (end >= 0 && text[end + 1] !== "$" && !isSpace(text[end - 1]) && !/[A-Za-z_0-9]/u.test(text[end + 1] ?? "")) {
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

// The pre-pass cannot know whether indentation opens a block or whether
// escaped parentheses are part of a URL. Recover those fields from the same
// parser before the structure and workspace-link passes change positions.
export function remarkCodevalancheAssistantMathLiterals(
  this: { parse: (value: string) => unknown },
  options: { source: string | null },
) {
  const source = options.source
  if (!source || !/\\[([]/u.test(source)) return
  return (tree: Root) => {
    const masked = new Map<number, Nodes>()
    const visit = (root: Root, original: boolean) => {
      const stack: Nodes[] = [root]
      while (stack.length) {
        const node = stack.pop()!
        if ("children" in node) for (const child of node.children) stack.push(child)
        const offset = node.position?.start.offset
        if (offset === undefined) continue
        if (!original) {
          if ((node.type === "code" || node.type === "inlineCode") && node.value.includes("$$")
            || "url" in node && (node.url.includes("$$") || node.title?.includes("$$"))) {
            masked.set(offset, node)
          }
          continue
        }
        const target = masked.get(offset)
        if (!target || target.type !== node.type || target.position?.end.offset !== node.position?.end.offset) continue
        if ((target.type === "code" || target.type === "inlineCode") && (node.type === "code" || node.type === "inlineCode")) {
          target.value = node.value
        } else if ("url" in target && "url" in node) {
          target.url = node.url
          target.title = node.title
        }
      }
    }
    visit(tree, false)
    if (masked.size) visit(this.parse(source) as Root, true)
  }
}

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
