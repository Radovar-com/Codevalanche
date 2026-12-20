import assert from "node:assert/strict"
import test from "node:test"
import { unified } from "unified"
import remarkParse from "remark-parse"
import remarkGfm from "remark-gfm"
import remarkRehype from "remark-rehype"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import ReactMarkdown from "react-markdown"
import type { Nodes, Root } from "mdast"
import { remarkCodevalancheAssistantProse } from "../../app/studio/_components/chatMessageMarkdownRemark.ts"
import { formatAssistantMessageMarkdown } from "../../app/studio/_components/chatMessageMarkdown.ts"

function codeNodes(tree: Root) {
  const result: unknown[] = []
  const pending: Nodes[] = [tree]
  while (pending.length) {
    const node = pending.pop()!
    if (node.type === "code" || node.type === "inlineCode") result.push(structuredClone(node))
    else if ("children" in node) pending.push(...node.children)
  }
  return result
}

const examples = [
  "> > ~~~\n> > src/lib/inner.ts\n> ~~~\n> src/lib/outer.ts https://example.test/raw\n> ~~~",
  "- - ~~~ts\n    src/lib/inner.ts https://example.test/raw\n    ~~~\n\nAfter src/lib/after.ts",
  "[^one]:\n    ~~~ts\n    src/lib/a.ts https://example.test/raw\n    ~~~\n\nUse [^one]",
  "| A | B |\n| - | - |\n| `src/lib/a.ts \\| src/lib/b.ts` | y |",
  '[link](path`tick) `src/lib/raw.ts`',
  '[label](src/lib/a.ts "title `tick") `src/lib/raw.ts`',
  "> >\t~~~ts\n> >\tconst expected = \"Ã¢\"\n> >\t~~~~",
  ">\n>     literal src/lib/a.ts https://example.test/raw\n>\n> After src/lib/prose.ts",
]

test("R08 remark: existing CommonMark/GFM tree code nodes keep raw positions values and metadata", () => {
  for (const base of examples) for (const fence of ["~~~", "```"]) for (const newline of ["\n", "\r\n"]) {
    const source = base.replaceAll("~~~", fence).replaceAll("\n", newline)
    const processor = unified().use(remarkParse).use(remarkGfm).use(remarkCodevalancheAssistantProse, { workspaceId: "fixture" })
    const tree = processor.parse(source)
    const before = codeNodes(tree)
    assert.ok(before.length > 0, "the existing real parser recognizes each code control")
    const result = processor.runSync(tree, { value: source })
    assert.deepEqual(codeNodes(result), before, JSON.stringify(source))
  }
})

test("R08 remark: GFM table prose has no synthetic code masks and keeps paths actionable", () => {
  // Both paths have the existing supported whitespace prefix. The unmatched
  // backticks must not invent an inline-code span across independent rows.
  const source = "| A | B |\n| - | - |\n| ` src/lib/a.ts | x |\n| src/lib/b.ts` | y |"
  const actual = renderToStaticMarkup(createElement(ReactMarkdown, {
    children: source, remarkPlugins: [remarkGfm, [remarkCodevalancheAssistantProse, { workspaceId: "fixture" }]],
  }))
  assert.doesNotMatch(actual, /<code>/)
  assert.match(actual, /path=src%2Flib%2Fa.ts/)
  assert.match(actual, /path=src%2Flib%2Fb.ts/)
})

function renderedSemantics(source: string, plugin: boolean, runtimeWrittenTranscript = false) {
  const processor = unified().use(remarkParse).use(remarkGfm)
  if (plugin) processor.use(remarkCodevalancheAssistantProse, { workspaceId: "fixture", conversationId: "chat", runtimeWrittenTranscript })
  processor.use(remarkRehype)
  const tree = processor.runSync(processor.parse(source), { value: source })
  // Positions are parser bookkeeping; the semantic DOM shape is the contract.
  return JSON.parse(JSON.stringify(tree, (key, value) => key === "position" ? undefined : value))
}

test("R08 remark: prose editor links and runtime provenance agree with the compatibility string API", () => {
  for (const source of [
    "Open src/lib/a.ts:12 and https://example.test/a?x=1&y=2.",
    "See [the file](src/lib/a.ts) and [external](https://example.test/a).",
    String.raw`Open <C:\Work\project\src\a.ts:12> and <\\server\share\src\a.ts>.`,
    "Literal prose with an escaped \\` before src/lib/a.ts and `src/lib/code.ts`.",
    "An entity-authored encoding fixture Ã&#162; stays literal alongside Ã¢.",
    "## Result\n\nAm terminat.\n\n## Status\nRun-ul a esuat.",
    "Run-ul a esuat: claude_cli_external_agent_failed",
    "Ordinary prose 24/7 and/or version 1.2.3.",
  ]) for (const runtimeWrittenTranscript of [false, true]) {
    const formatted = formatAssistantMessageMarkdown(source, "fixture", { conversationId: "chat", runtimeWrittenTranscript })
    assert.deepEqual(renderedSemantics(source, true, runtimeWrittenTranscript), renderedSemantics(formatted, false), source)
  }
})

test("R08 remark: literal angle paths keep their source positions after entities and escapes", () => {
  const windows = String.raw`C:\Work\src\a.ts`
  const unc = String.raw`\\server\share\src\b.ts`
  for (const base of [
    `Entity &lt;note&gt; then <${windows}>.`,
    `Entities &lt;one&gt; &lt;two&gt; then <${windows}> and <${unc}>.`,
    String.raw`Escaped \<note\> then <${windows}> and &lt;C:\fake\entity.ts&gt;.`,
    `Entity &lt;${windows}&gt; then <${windows}>.`,
    `Ã¢ &lt;note&gt; then <${windows}>.`,
    `Entity &#10;&lt;note&gt; then <${windows}>.`,
    `Entity &#13;&#10;&lt;note&gt; then <${windows}>.`,
    String.raw`Entity &lt;note&gt; then <C:\Work\src\a&#46;ts>.`,
    `> Entity &lt;note&gt;\n> then <${windows}>.`,
  ]) for (const source of [base, base.replaceAll("\n", "\r\n")]) {
    // Independent real parser + compatibility producer retains authored prose
    // while binding only the literal source angle path at its actual location.
    assert.deepEqual(renderedSemantics(source, true), renderedSemantics(formatAssistantMessageMarkdown(source, "fixture", { conversationId: "chat" }), false), source)
  }
  for (const source of [String.raw`Escaped \<C:\Work\src\a.ts\> then &lt;\\server\share\src\b.ts&gt;.`, String.raw`Escaped \<\\server\share\src\b.ts\>.`, String.raw`Escaped <C:\Work\src\a.ts\> and <\\server\share\src\b.ts\>.`]) {
    assert.deepEqual(renderedSemantics(source, true), renderedSemantics(source, false), "escaped or entity-created angles retain their actual parsed prose")
  }
})

test("R08 remark: renderer invokes its existing parser once and preserves escaped code context", () => {
  let parses = 0
  const countActualParser = function (this: ReturnType<typeof unified>) {
    const parse = this.parser!
    this.parser = (...args) => { parses += 1; return parse(...args) }
  }
  const source = examples.join("\n\n")
  const html = renderToStaticMarkup(createElement(ReactMarkdown, {
    children: source, remarkPlugins: [remarkGfm, countActualParser, [remarkCodevalancheAssistantProse, { workspaceId: "fixture" }]],
  }))
  assert.equal(parses, 1)
  assert.ok(html.includes("src/lib/raw.ts"))
  assert.ok(html.includes("path=src%2Flib%2Fafter.ts"))
})

test("R08 remark: transformation alone remains incremental over a long parsed prose node", (t) => {
  const samples: { bytes: number; ms: number }[] = []
  for (const bytes of [8000, 32000, 128000]) {
    const source = "[x](".repeat(bytes / 4)
    // This is the parser's actual tree, not a fabricated text-node identity.
    const parser = unified().use(remarkParse).use(remarkGfm)
    const original = parser.parse(source)
    const start = performance.now()
    remarkCodevalancheAssistantProse({ workspaceId: "fixture" })(original, { value: source })
    samples.push({ bytes, ms: performance.now() - start })
  }
  t.diagnostic(JSON.stringify(samples))
  assert.ok(samples[2]!.ms < 250, "the presentation transform does not add another full-parser cost")
})
