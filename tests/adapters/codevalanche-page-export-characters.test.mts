import test from "node:test"
import assert from "node:assert/strict"
import { fileName } from "../../lib/desktop/codevalancheBoardExport.ts"
import { convertCodevalanchePageToMarkdown } from "../../lib/desktop/codevalanchePageMarkdown.ts"
import { codevalanchePageThemeCss, type CodevalanchePageTheme } from "../../lib/desktop/codevalanchePageTheme.ts"

test("board filenames replace every C0 control without altering printable Unicode", () => {
  for (let n = 0; n < 32; ++n) assert.equal(fileName("Ș" + String.fromCharCode(n) + "📄"), "Ș-📄")
  assert.equal(fileName("A /B:*?"), "A -B---")
})

test("theme declarations reject every C0 control, style terminators and escapes", () => {
  const css = (value: string) => codevalanchePageThemeCss({ "--page-bg": value } as CodevalanchePageTheme, "light")
  for (const char of [...Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)), ..."<>{};\\"]) {
    assert.equal(css("red" + char), ":root{color-scheme:light}")
  }
  assert.equal(css("rgb(1 2 3)"), ":root{color-scheme:light;--page-bg:rgb(1 2 3)}")
})

test("Markdown collapses nonbreaking spaces and adjacent whitespace together", () => {
  const empty = { body: { childNodes: [] } } as unknown as Document
  assert.equal(convertCodevalanchePageToMarkdown(empty, "Alpha\u00a0\n Beta").markdown, "# Alpha Beta\n")
})
