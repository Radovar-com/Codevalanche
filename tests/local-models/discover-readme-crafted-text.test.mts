// A model's description on Hugging Face is anybody's text. One written for it held the window for seconds, because
// every mark that never closes was looked for again from each earlier one.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import test from "node:test"
import ts from "typescript"
import { getEnvironment } from "../../lib/config/environment.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

// The app ships this React; the development one spends most of the time on its own checks.
Object.assign(getEnvironment(), { NODE_ENV: "production" })
const { default: React } = await import("react")
const { renderToStaticMarkup } = await import("react-dom/server")
registerRepositoryImportResolution()
registerHooks({
  load(url, context, next) {
    if (!url.endsWith(".tsx")) return next(url, context)
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    })
    return { format: "module", shortCircuit: true, source: outputText }
  },
})
const { renderCodevalancheDiscoverReadme } = await import("../../app/studio/settings/_components/codevalancheDesktopLocalAiDiscoverReadme.tsx")

const LENGTH = 200_000
const fill = (piece: string, length = LENGTH) => piece.repeat(Math.ceil(length / piece.length)).slice(0, length)
const cell = (text: string) => `<table><tr><td>${text}</td></tr></table>`
const nested = (open: string, close: string) => {
  const depth = Math.floor(LENGTH / (open.length + close.length))
  return open.repeat(depth) + close.repeat(depth)
}
const CRAFTED: Record<string, string> = {
  "comments never closed": fill("<!--"),
  "tables never closed": fill("<table "),
  "open tables never closed": fill("<table>"),
  "table openings before one end": `${fill("<table ")}</table>`,
  "table openings in a pipe row": `| ${fill("<table ")}`,
  "rows never closed": `<table>${fill("<tr>")}</table>`,
  "row openings without an end": `<table>${fill("<tr ")}</table>`,
  "cells never closed": `<table><tr>${fill("<td>")}</tr></table>`,
  "less-than signs": fill("<"),
  "less-than signs in a cell": `| ${fill("<")} |`,
  "letters after less-than signs": fill("<a "),
  "images never closed": fill("<img "),
  "comments in a cell": `| ${fill("<!--")} |`,
  "scripts in a cell": cell(fill("<script>")),
  "script openings in a cell": cell(fill("<script ")),
  "scripts and styles in a cell": cell(fill("<script><style>")),
  "comments inside comments": `| ${nested("<!-", "--->")} |`,
  "scripts inside scripts": cell(nested("<scr<script></script>ipt>", "</scr<script></script>ipt>")),
  "line breaks never closed": fill("<br "),
  "square brackets": fill("["),
  "links never closed": fill("[a]("),
  "links without an address": fill("[a]"),
  "image marks": fill("!["),
  "images without an end": fill("![]("),
  "backticks": fill("`"),
  "code never closed": fill("`` a"),
  "stars": fill("*"),
  "bold never closed": fill("**a "),
  "spaces in a heading": `#${fill(" ")}a\u2028b`,
  "spaces in a list item": `-${fill(" ")}a\u2028b`,
  "spaces in a numbered item": `1.${fill(" ")}a\u2028b`,
}

test("a crafted description of 200,000 characters is read at once", async t => {
  renderCodevalancheDiscoverReadme(fill("# A\n\n| a | b |\n", 20_000))
  for (const [name, markdown] of Object.entries(CRAFTED)) await t.test(name, () => {
    const cpu = process.cpuUsage()
    renderCodevalancheDiscoverReadme(markdown)
    const used = process.cpuUsage(cpu)
    const milliseconds = (used.user + used.system) / 1000
    assert.ok(milliseconds < 500, `${Math.round(milliseconds)} ms of processor time`)
  })
})

const html = (markdown: string) => renderToStaticMarkup(React.createElement(React.Fragment, null, ...renderCodevalancheDiscoverReadme(markdown)))
  .replace(/ (?:class|data-testid|scope)="[^"]*"/g, "")

test("an ordinary description reads as before", () => {
  assert.equal(html([
    "<!-- card -->", "# Qwen4 `35B`", "", "<p align=\"center\"><img src=\"https://x.test/a.png\"/>Fast &amp; small</p>",
    "A **bold** and *soft* [link](https://x.test) with ![logo](https://x.test/b.png).", "",
    "- one", "* two", "1. three", "", "> quoted", "", "```", "a < b [c](d)", "```",
    "| Name | Score |", "| --- | :---: |", "| <b>Coding</b> | 9<!-- x --> |", "",
    "<table><thead><tr><th>K</th><TH>V</TH></tr></thead><tr><td>a<br>b</td><td><script>x</script>2</td></tr></table>", "",
    "## End",
  ].join("\n")), [
    "<p><span>Qwen4 </span><code>35B</code><span></span></p>",
    "<p><span>Fast &amp; small A </span><strong>bold</strong><span> and </span><em>soft</em><span> link with logo.</span></p>",
    "<ul><li><span>one</span></li><li><span>two</span></li><li><span>three</span></li></ul>",
    "<p>quoted</p>", "<pre>a &lt; b [c](d)</pre>",
    "<div><table><thead><tr><th><span>Name</span></th><th><span>Score</span></th></tr></thead><tbody><tr><td><span>Coding</span></td><td><span>9</span></td></tr></tbody></table></div>",
    "<div><table><thead><tr><th><span>K</span></th><th><span>V</span></th></tr></thead><tbody><tr><td><span>a</span></td></tr></tbody></table></div>",
    "<p><span>b | 2 |</span></p>", "<p><span>End</span></p>",
  ].join(""))
})

test("a mark that never closes stays as it was written", () => {
  assert.equal(html("a <!-- b"), "<p><span>a &lt;!-- b</span></p>")
  assert.equal(html("a <table b"), "<p><span>a &lt;table b</span></p>")
  assert.equal(html("a <img b"), "<p><span>a &lt;img b</span></p>")
  assert.equal(html("[a] ![b] [c](d [e"), "<p><span>[a] ![b] [c](d [e</span></p>")
  assert.equal(html("![a [b](c)"), "<p><span>a [b</span></p>")
})
