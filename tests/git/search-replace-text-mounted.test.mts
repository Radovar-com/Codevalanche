import { LANGUAGE_NAMES, localizedSource } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"

const entry = `
  import { createRoot } from "react-dom/client"
  import { CodevalancheStudioSearchReplacePanel } from "@/app/studio/_components/CodevalancheStudioSearchReplacePanel"
  import { CodevalancheStudioSearchReplacePreview } from "@/app/studio/_components/CodevalancheStudioSearchReplacePreview"
  import { createInitialCodevalancheStudioSearchReplaceState } from "@/app/studio/_components/codevalancheStudioSearchReplaceModel"
  const match = { matchId: "m", lineNumber: 1, columnNumber: 1, linePreview: "foo one", previewMatchStart: 0, previewMatchEnd: 3 }
  const controller = {
    dirtyPaths: [], selectedMatchCount: 1, dispatch() {},
    state: { ...createInitialCodevalancheStudioSearchReplaceState(), query: "foo", replacement: "bar", status: "preview",
      report: { matchCount: 1, fileCount: 1, files: [{ path: "a.txt", matchCount: 1, matches: [match] }], skippedFiles: [], truncated: false, truncationReason: null },
      plan: { query: "foo", replacement: "bar", matchCount: 1, fileCount: 1, totalByteDelta: 0, refusals: [], files: [] } },
  }
  createRoot(document.getElementById("root")).render(<>
    <CodevalancheStudioSearchReplacePanel controller={controller} />
    <CodevalancheStudioSearchReplacePreview controller={controller} />
  </>)
`

test("search and replace says what it replaces in plain quotes, and its found lines start at the left", async t => {
  const bundle = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, charset: "utf8", define: { "process.env": "{}" }, jsx: "automatic", write: false,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })

  const title = page.getByTestId("search-replace-preview-panel").locator("p").first()
  await t.test("the title", async () => assert.equal(await title.textContent(), "Replace “foo” with “bar”"))
  await t.test("the found line", async () => {
    const classes = (await page.getByTestId("search-replace-match-open").getAttribute("class"))!.split(/\s+/)
    assert.ok(classes.includes("justify-start") && !classes.includes("justify-center"))
  })
})

test("no language shows an HTML code instead of the character", () => {
  // The pages under "desktop." are HTML documents: there the codes are right.
  const found = LANGUAGE_NAMES.filter(name => localizedSource(name).split("\n")
    .some(line => !line.startsWith('  "desktop.') && /&(?:[lr][sd]quo|quot|apos|amp|lt|gt|nbsp|hellip|[mn]dash|#\d+);/.test(line)))
  assert.deepEqual(found, [])
})
