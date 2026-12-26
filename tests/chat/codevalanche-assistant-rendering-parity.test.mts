import assert from "node:assert/strict"
import test from "node:test"

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import remarkParse from "remark-parse"
import * as sugarHigh from "sugar-high"
import * as sugarHighPresets from "sugar-high/presets"
import { unified } from "unified"
import type { Nodes, Root } from "mdast"

import {
  createCodevalancheCodeHighlighter,
  hasCodevalancheAnsiEscapes,
  resolveCodevalancheCodeLanguageKind,
  stripCodevalancheAnsiEscapes,
  type CodevalancheSugarHighModule,
  type CodevalancheSugarHighPresets,
} from "../../app/studio/_components/codevalancheStudioAssistantCodeHighlight.ts"
import { rehypeCodevalancheAssistantFootnoteLabel, remarkCodevalancheAssistantStructure, slugifyCodevalancheAssistantHeading } from "../../app/studio/_components/chatMessageMarkdownStructure.ts"
import { prepareCodevalancheAssistantMath, remarkCodevalancheAssistantMathRestore } from "../../app/studio/_components/codevalancheStudioAssistantMath.ts"
import {
  buildCodevalancheLiveVisualDocument,
  readCodevalancheLiveVisualFailedMessage,
  readCodevalancheLiveVisualHeightMessage,
} from "../../lib/desktop/codevalancheDesktopLiveVisualFrame.ts"

/**
 * ANSWERS READ LIKE THE CLAUDE AND CODEX APPS (owner, 13 Oct 2026) -- the pure
 * halves: the highlighter, the math pre-pass, the structure pass (headings,
 * alerts, the safe inline HTML) and the mermaid page. The mounted half is
 * `tests/components/codevalanche-assistant-rendering-parity-mounted.test.mts`.
 */

const ESC = String.fromCharCode(27)
const highlight = createCodevalancheCodeHighlighter(
  sugarHigh as unknown as CodevalancheSugarHighModule,
  sugarHighPresets as unknown as CodevalancheSugarHighPresets,
)

function textOf(html: string): string {
  return html.replace(/<[^>]+>/gu, "").replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, "\"").replace(/&#39;/gu, "'").replace(/&amp;/gu, "&")
}

const SAMPLES: Record<string, string> = {
  ts: "// a comment\nexport const total: number = items.reduce((sum, item) => sum + item.price, 0)\nconst label = `total ${total}` // done",
  tsx: "export function Card({ title }: { title: string }) {\n  return <div className=\"card\">{title && <b>{title}</b>}</div>\n}",
  python: "# comment\ndef grow(visits: list[int]) -> int:\n    return visits[-1] - visits[0]  # delta\nprint(f\"Creșterea: {grow([18, 25, 34])}\")",
  rust: "fn main() {\n    let v: Vec<i32> = vec![1, 2, 3];\n    println!(\"{:?}\", v); // print\n}",
  go: "package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Println(\"salut\") }",
  sql: "-- the top ten\nSELECT name, COUNT(*) AS total FROM orders WHERE total > 5 GROUP BY name;",
  bash: "#!/usr/bin/env bash\nexport PORT=3217 # dev\nnpm run build && echo \"$PORT\" | tee out.log",
  powershell: "# list\n$items = Get-ChildItem -Path . -Filter *.ts\n$items | ForEach-Object { Write-Host $_.Name }",
  yaml: "# config\nname: galerie\nports:\n  - 3217\nenabled: true",
  json: "{\n  \"name\": \"galerie\",\n  \"count\": 3,\n  \"ok\": true,\n  \"none\": null\n}",
  css: ".card > h2 { color: #333; margin: 0 auto; } /* title */",
  text: "just <text> & \"quotes\"\n\nwith an empty line",
}

test("highlighting keeps every character of the code, in every language it knows", () => {
  for (const [language, code] of Object.entries(SAMPLES)) {
    const html = highlight(code, language)
    assert.equal(textOf(html), code, `${language}: the text is unchanged`)
    assert.equal(html.split("\n").length, code.split("\n").length, `${language}: one line per line`)
    assert.ok(html.split("\n").every((line) => line.startsWith("<span class=\"sh__line")), `${language}: every line is a line span`)
    assert.doesNotMatch(html, /style=/u, `${language}: colours come from the theme's classes, never inline`)
  }
  assert.equal(highlight("", null), "<span class=\"sh__line\"></span>")
})

test("highlighting names keywords, types, functions, strings, numbers and comments", () => {
  const html = highlight(SAMPLES.ts!, "ts")
  for (const kind of ["keyword", "string", "comment", "function"]) {
    assert.match(html, new RegExp(`sh__token--${kind}`, "u"), `ts has a ${kind}`)
  }
  assert.match(highlight("const n = 42", "ts"), /class="sh__token--number"[^>]*>42</u)
  assert.match(highlight("let x: string = \"a\"", "ts"), /class="sh__token--type"[^>]*>string</u)
  assert.match(highlight("def f():\n    return None", "python"), /sh__token--keyword/u)
  assert.equal(resolveCodevalancheCodeLanguageKind("TypeScript"), resolveCodevalancheCodeLanguageKind("ts"))
  assert.equal(resolveCodevalancheCodeLanguageKind("patch"), "diff")
})

test("a diff colours whole lines: added, removed, hunk and header", () => {
  const diff = [
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,3 +1,3 @@",
    " const a = 1",
    "-const b = 2",
    "+const b = 3",
    "+const c = 4",
    "-// gone",
    " export { a }",
  ].join("\n")
  const html = highlight(diff, "diff")
  assert.equal(textOf(html), diff)
  const kinds = html.split("\n").map((line) => /sh__line--diff-(\w+)/u.exec(line)?.[1] ?? "context")
  assert.deepEqual(kinds, ["meta", "meta", "meta", "hunk", "context", "remove", "add", "add", "remove", "context"])
  // While a diff streams, a half-written line is still a line.
  assert.match(highlight("-const b", "diff"), /sh__line--diff-remove/u)
})

test("terminal colours are drawn as calm spans; the clipboard gets the bare text", () => {
  const output = `${ESC}[32m✓ passed${ESC}[0m 12 ${ESC}[1;31m✗ failed${ESC}[0m ${ESC}[2mdim${ESC}[22m ${ESC}[38;5;208mx${ESC}[0m ${ESC}]0;title${String.fromCharCode(7)}`
  assert.equal(hasCodevalancheAnsiEscapes(output), true)
  assert.equal(stripCodevalancheAnsiEscapes(output), "✓ passed 12 ✗ failed dim x ")
  const html = highlight(output, "console")
  assert.equal(html.includes(ESC), false, "no escape character reaches the page")
  assert.doesNotMatch(textOf(html), /\[(?:\d+;)*\d*m/u, "no [32m text either")
  assert.equal(textOf(html), "✓ passed 12 ✗ failed dim x ")
  assert.match(html, /class="cv-ansi-green"[^>]*>✓ passed/u)
  assert.match(html, /cv-ansi-bold/u)
  assert.match(html, /cv-ansi-red/u)
  assert.match(html, /cv-ansi-dim/u)
  // Cut off mid-stream, a sequence is consumed whole -- never shown as "[3".
  assert.equal(stripCodevalancheAnsiEscapes(`$ npm test\n${ESC}[3`), "$ npm test\n")
  assert.equal(textOf(highlight(`$ npm test\n${ESC}[3\n`, "console")), "$ npm test\n\n")
})

function mathTree(markdown: string): { tree: Root; prepared: string; hasMath: boolean } {
  const { markdown: prepared, hasMath } = prepareCodevalancheAssistantMath(markdown)
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath, { singleDollarTextMath: true })
    .use(remarkCodevalancheAssistantMathRestore, { source: markdown })
  const tree = processor.runSync(processor.parse(prepared)) as Root
  return { tree, prepared, hasMath }
}

function nodesOf(tree: Root, type: string): Nodes[] {
  const found: Nodes[] = []
  const pending: Nodes[] = [tree]
  while (pending.length) {
    const node = pending.pop()!
    if (node.type === type) found.push(node)
    if ("children" in node) pending.push(...(node.children as Nodes[]))
  }
  return found
}

function plainText(tree: Root): string {
  return nodesOf(tree, "text").map((node) => (node as { value: string }).value).reverse().join("")
}

test("math: $…$, $$…$$, \\(…\\) and \\[…\\]; a price is never math", () => {
  const prices = prepareCodevalancheAssistantMath("Costă $5 și $10, iar pachetul $20.")
  assert.equal(prices.hasMath, false, "two prices are not a formula")
  assert.equal(prices.markdown, "Costă $5 și $10, iar pachetul $20.", "and nothing is rewritten when there is no math")

  const mixed = mathTree("Costă $5 și $10; formula $E = mc^2$ rămâne.")
  assert.equal(mixed.hasMath, true)
  assert.equal(mixed.prepared.length, "Costă $5 și $10; formula $E = mc^2$ rămâne.".length, "the pre-pass keeps every offset")
  assert.deepEqual(nodesOf(mixed.tree, "inlineMath").map((node) => (node as { value: string }).value), ["E = mc^2"])
  assert.match(plainText(mixed.tree), /Costă \$5 și \$10; formula/u, "the prices come back as dollars")

  const display = mathTree("Integrala:\n\n$$\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n$$\n\nși $$a+b$$ în text.")
  assert.equal(nodesOf(display.tree, "math").length, 1, "a $$ block is display math")
  assert.deepEqual(nodesOf(display.tree, "inlineMath").map((node) => (node as { value: string }).value), ["a+b"])

  const tex = mathTree("Aria \\(\\pi r^2\\) și\n\n\\[\\sum_{i=1}^n i = \\frac{n(n+1)}{2}\\]\n\nApoi \\[link\\] rămâne.")
  assert.deepEqual(nodesOf(tex.tree, "inlineMath").map((node) => (node as { value: string }).value), ["\\pi r^2"])
  assert.deepEqual(nodesOf(tex.tree, "math").map((node) => (node as { value: string }).value), ["\\sum_{i=1}^n i = \\frac{n(n+1)}{2}"])
  assert.match(plainText(tex.tree), /Apoi \[link\] rămâne/u, "an escaped bracket that holds no TeX stays text")

  const lone = mathTree("$$x^2 + y^2 = z^2$$")
  assert.equal(nodesOf(lone.tree, "math").length, 1, "a lone $$…$$ paragraph is display math, centred")

  const code = prepareCodevalancheAssistantMath("```sh\necho $HOME $PATH\n```\n\nși `$x$` în cod")
  assert.equal(code.hasMath, false, "code is never math")
  assert.equal(code.markdown, "```sh\necho $HOME $PATH\n```\n\nși `$x$` în cod")
})

// 26 Dec 2026: the time doubled with every marker (26 took 1.3 s, 32 over a minute), and the window froze.
test("math: a row of list markers beside a formula is read at once, and a fence after markers is still code", () => {
  const row = "-  ".repeat(28) + "text"
  const started = performance.now()
  const read = mathTree(`${row}\n\nformula $x^2$`)
  assert.ok(performance.now() - started < 1_000, "28 markers took over 5 s")
  assert.deepEqual(nodesOf(read.tree, "inlineMath").map((node) => (node as { value: string }).value), ["x^2"])
  for (const markers of ["- ", "-  >  ", "1.\t* ", "> -   + "]) {
    assert.equal(prepareCodevalancheAssistantMath(`${markers}\`\`\`sh\n$x$\n\`\`\``).hasMath, false, markers)
  }
})

function renderStructure(markdown: string, prefix = "cv-m-"): string {
  return renderToStaticMarkup(createElement(ReactMarkdown, {
    remarkPlugins: [remarkGfm, [remarkCodevalancheAssistantStructure, { anchorPrefix: prefix }]],
    remarkRehypeOptions: { clobberPrefix: prefix },
    children: markdown,
  }))
}

test("headings keep their level and get message-unique ids with GitHub slugs (diacritics kept) or a Pandoc {#id}", () => {
  assert.equal(slugifyCodevalancheAssistantHeading("Ședința de mâine — plan!"), "ședința-de-mâine--plan")
  assert.equal(slugifyCodevalancheAssistantHeading("Ce s-a schimbat în această săptămână"), "ce-s-a-schimbat-în-această-săptămână")
  const html = renderStructure("# Raport\n\n## Raport\n\n### Detalii tehnice {#detalii}\n\n#### Notă: riscuri\n\n[Sari](#detalii)")
  assert.match(html, /<h1 id="cv-m-raport" data-cv-anchor="raport">Raport<\/h1>/u)
  assert.match(html, /<h2 id="cv-m-raport-1" data-cv-anchor="raport-1">Raport<\/h2>/u)
  assert.match(html, /<h3 id="cv-m-detalii" data-cv-anchor="detalii">Detalii tehnice<\/h3>/u, "the {#id} is the anchor, not text")
  assert.match(html, /<h4 id="cv-m-notă-riscuri" data-cv-anchor="notă-riscuri">/u)
})

test("GitHub alerts become marked quotes, also when two are written without a blank line", () => {
  const separate = renderStructure("> [!NOTE]\n> Informație utilă.\n\n> [!TIP]\n> Un sfat.\n\n> [!IMPORTANT]\n> Ceva.\n\n> [!WARNING]\n> Atenție.\n\n> [!CAUTION]\n> Pericol.")
  assert.deepEqual([...separate.matchAll(/<blockquote data-cv-alert="(\w+)">/gu)].map((match) => match[1]), ["note", "tip", "important", "warning", "caution"])
  assert.doesNotMatch(separate, /\[!/u, "no marker is left as text")
  const glued = renderStructure("> [!NOTE]\n> Prima.\n> [!WARNING]\n> A doua.")
  assert.deepEqual([...glued.matchAll(/<blockquote data-cv-alert="(\w+)">/gu)].map((match) => match[1]), ["note", "warning"])
  assert.match(glued, /Prima\./u)
  assert.match(glued, /A doua\./u)
  assert.doesNotMatch(glued, /\[!/u)
  const plain = renderStructure("> Un citat obișnuit.\n> > Și unul în el.")
  assert.equal((plain.match(/<blockquote>/gu) ?? []).length, 2, "an ordinary quote stays a quote")
})

test("the safe inline HTML subset renders; every other tag and every attribute stays literal", () => {
  const inline = renderStructure("Apasă <kbd>Ctrl</kbd>+<kbd>C</kbd>, H<sub>2</sub>O, x<sup>2</sup> și<br>rând nou<br/>\nși încă unul.")
  assert.match(inline, /<kbd>Ctrl<\/kbd>\+<kbd>C<\/kbd>/u)
  assert.match(inline, /H<sub>2<\/sub>O/u)
  assert.match(inline, /x<sup>2<\/sup>/u)
  assert.match(inline, /și<br\/>rând nou<br\/>și încă unul/u, "one line break per <br>, even before a newline")
  assert.doesNotMatch(inline, /&lt;kbd/u)

  const details = renderStructure("<details>\n<summary>Detalii de implementare</summary>\n\nAscuns **îngroșat** aici.\n\n</details>\n\n<details><summary>Pe un rând</summary>Corpul scurt</details>")
  assert.match(details, /<details>\s*<summary>Detalii de implementare<\/summary>\s*<p>Ascuns <strong>îngroșat<\/strong> aici\.<\/p>\s*<\/details>/u)
  assert.match(details, /<details>\s*<summary>Pe un rând<\/summary>\s*<p>Corpul scurt<\/p>\s*<\/details>/u, "the one-line form too")

  const attributes = renderStructure("<kbd onclick=\"alert(1)\" class=\"x\">K</kbd>")
  assert.doesNotMatch(attributes, /onclick|class=/u, "attributes never reach the page")

  const dangerous = renderStructure([
    "<script>window.__cvGalleryPwned = \"script\"; alert(1)</script>",
    "",
    "Text <img src=x onerror=alert(1)> și <b>nu trebuie să fie îngroșat</b> și <iframe src=\"https://evil.example/\"></iframe>.",
    "",
    "<svg><circle r=\"5\"/></svg> &amp; &lt;b&gt;",
  ].join("\n"))
  assert.doesNotMatch(dangerous, /<(?:script|img|b|iframe|svg|circle)[\s>/]/u, "no live element from the answer")
  for (const literal of ["&lt;script&gt;", "&lt;img src=x onerror=alert(1)&gt;", "&lt;b&gt;nu trebuie să fie îngroșat&lt;/b&gt;", "&lt;iframe"]) {
    assert.ok(dangerous.includes(literal), `${literal} is shown as text`)
  }
})

test("footnotes: ids unique to the message, a hidden label, and a way back", () => {
  const html = renderToStaticMarkup(createElement(ReactMarkdown, {
    remarkPlugins: [remarkGfm, [remarkCodevalancheAssistantStructure, { anchorPrefix: "cv-m-" }]],
    rehypePlugins: [[rehypeCodevalancheAssistantFootnoteLabel, { anchorPrefix: "cv-m-" }]],
    remarkRehypeOptions: { clobberPrefix: "cv-m-", footnoteLabel: "Footnotes", footnoteBackLabel: (index: number) => `Back to reference ${index + 1}` },
    children: "Raportul[^1] și ședința[^note].\n\n[^1]: Raportul intern.\n[^note]: Discuția.",
  }))
  assert.match(html, /<a href="#cv-m-fn-1" id="cv-m-fnref-1" data-footnote-ref="true" aria-describedby="cv-m-footnote-label">1<\/a>/u)
  assert.match(html, /<h2 class="sr-only" id="cv-m-footnote-label">Footnotes<\/h2>/u)
  assert.doesNotMatch(html, /"footnote-label"/u, "the label id is the message's own")
  assert.match(html, /<li id="cv-m-fn-1">/u)
  assert.match(html, /<li id="cv-m-fn-note">/u)
  assert.match(html, /href="#cv-m-fnref-1" data-footnote-backref="" aria-label="Back to reference 1" class="data-footnote-backref">↩<\/a>/u)
})

test("Mermaid is refused by the executable frame; failure protocol remains strict", () => {
  assert.equal(buildCodevalancheLiveVisualDocument("mermaid", "flowchart LR\nA-->B"), null)

  assert.equal(readCodevalancheLiveVisualFailedMessage({ type: "cv-visual-failed" }), true)
  assert.equal(readCodevalancheLiveVisualFailedMessage({ type: "cv-visual-failed", extra: 1 }), false)
  assert.equal(readCodevalancheLiveVisualFailedMessage({ type: "cv-visual-height", height: 10 }), false)
  assert.equal(readCodevalancheLiveVisualHeightMessage({ type: "cv-visual-failed" }), null)
})
