import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real "Save as Markdown" of a page, in a browser: nothing is replaced.
async function markdown(t: Parameters<typeof openCodevalancheChromiumBundle>[0], body: string): Promise<string> {
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import {buildPageMarkdownExport} from "@/app/studio/_components/studioPageMarkdownExport"
      window.run=async html=>(await buildPageMarkdownExport("Report",html)).markdown
      window.__ready=true
    `,
  }))
  return page.evaluate(html => (window as any).run(html), `<!doctype html><html><body>${body}</body></html>`)
}

test("an exponent or an index does not run into its number", async t => {
  const text = await markdown(t, "<p>Area: 10<sup>6</sup> m<sup>2</sup> of H<sub>2</sub>O</p>")
  assert.match(text, /Area: 10<sup>6<\/sup> m<sup>2<\/sup> of H<sub>2<\/sub>O/u)
})

test("values under joined cells keep their own column", async t => {
  const text = await markdown(t, `<table>
    <tr><th>Quarter</th><th colspan="2">Sales</th><th>Note</th></tr>
    <tr><td rowspan="3">Q1</td><td>Jan</td><td>10</td><td>a</td></tr>
    <tr><td>Feb</td><td>20</td><td rowspan="2">b</td></tr>
    <tr><td>Mar</td><td>30</td></tr>
    <tr><td>Q2</td><td>Apr</td><td>40</td><td>c</td></tr></table>`)
  assert.deepEqual(text.split("\n").filter(line => line.startsWith("|")), [
    "| Quarter | Sales |  | Note |", "| --- | --- | --- | --- |",
    "| Q1 | Jan | 10 | a |", "|  | Feb | 20 | b |", "|  | Mar | 30 |  |", "| Q2 | Apr | 40 | c |",
  ])
})

test("a plain table is written as before", async t => {
  const text = await markdown(t, "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td></tr><tr><td>2</td><td>3</td></tr></table>")
  assert.deepEqual(text.split("\n").filter(line => line.startsWith("|")), ["| A | B |", "| --- | --- |", "| 1 |  |", "| 2 | 3 |"])
})
