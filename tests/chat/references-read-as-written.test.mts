/** 26 Dec 2026: an address, an attribute or a cell read as something it does not say. */
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildWorkspaceFigmaLiteExtraction } from "../../lib/codevalanche/workspace/workspaceFigmaIntakeExtraction.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

test("a model's table shows an escaped entity as it was written", async () => {
  const { parseCodevalancheDiscoverReadmeTable } = await import("../../app/studio/settings/_components/codevalancheDesktopLocalAiSectionHelpers.ts")
  assert.deepEqual(parseCodevalancheDiscoverReadmeTable("| Tag |\n| --- |\n| &amp;lt;b&amp;gt; &lt;i&gt; |")?.rows, [["&lt;b&gt; <i>"]])
})

test("only figma.com and its own subdomains are read as Figma", () => {
  const source = (host: string) => buildWorkspaceFigmaLiteExtraction({ uri: `https://${host}/design/abcdefghijklmnopqrstuv/File` }).source
  assert.equal(source("notfigma.com"), "design_file_reference")
  for (const host of ["figma.com", "www.figma.com"]) assert.equal(source(host), "figma_url", host)
})

test("the selector of a control finds it whatever its test id holds", async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent("<button>Save</button>")
  const observe = readFileSync(new URL("../../desktop/native/rust/browser-cdp/src/observation.js", import.meta.url), "utf8")
  for (const id of ["save", 'a"b', "a\\", 'a\\"b']) {
    await page.evaluate(value => document.querySelector("button")!.setAttribute("data-testid", value), id)
    const seen = await page.evaluate(observe) as { interactiveElements: { selector: string }[] }
    assert.equal(await page.evaluate(selector => document.querySelector(selector)?.textContent, seen.interactiveElements[0]!.selector), "Save", id)
  }
})
