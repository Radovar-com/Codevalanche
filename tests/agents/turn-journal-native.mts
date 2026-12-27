// Run via the workspace_domain::turn_selective_undo Rust test named browser_round_trip.
// The Rust parent owns the disposable project and validates its files after every POST.
import { createInterface } from "node:readline"
import assert from "node:assert/strict"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import { CODEVALANCHE_STUDIO_MESSAGES_RO as ro } from "../helpers/localizedTexts.mts"

const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
    import {createRoot} from 'react-dom/client'
    import {CodevalancheStudioAgentTurnJournalRow as Row} from './app/studio/_components/CodevalancheStudioAgentTurnJournalRow.tsx'
    createRoot(document.getElementById("root")).render(<Row workspaceId="fixture" runId="selected" />)
  ` },
  bundle: true, charset: "utf8", write: false, format: "iife", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "fixture-localization", setup(builder) {
    builder.onResolve({ filter: /codevalancheStudioLocalization/ }, () => ({ path: "ro", namespace: "fixture" }))
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ resolveDir: process.cwd(), contents: `
      const ro = ${JSON.stringify(ro)}
      export const translateCodevalancheStudio = key => ro[key] ?? key
      export const useCodevalancheStudioLocalization = () => ({ translator: {formattingLocale:'ro'}, t: translateCodevalancheStudio })
    ` }))
  } }],
})
const browser = await chromium.launch({ headless: true })
const replies = createInterface({ input: process.stdin })
const iterator = replies[Symbol.asyncIterator]()
try {
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.message))
  await page.route("**/*", async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (req.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
    if (!url.pathname.endsWith("/fixture/agent-turns")) return route.abort()
    process.stdout.write(JSON.stringify({
      method: req.method(), query: Object.fromEntries(url.searchParams), body: req.postDataJSON(),
    }) + "\n")
    const { value, done } = await iterator.next()
    assert.ok(!done)
    const { status, body } = JSON.parse(value)
    await route.fulfill({ status, json: body })
  })
  async function load() {
    await page.goto("http://127.0.0.1/fixture")
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
  }
  const choose = page.getByRole("button", { name: "Alege fișierele" })
  const apply = page.getByRole("button", { name: /Anulează modificările alese/ })
  const redo = page.getByRole("button", { name: "Refă", exact: true })
  const file = (name: string) => page.locator("label").filter({ hasText: name }).getByRole("checkbox")
  await load()
  await choose.click()
  await file("nou-ș.txt").check()
  await file("extra.bin").check()
  await apply.click()
  await redo.waitFor()
  await load()
  await page.getByText(/Modificările alese au fost anulate/).waitFor()
  await redo.click()
  await choose.click()
  await file("editable.txt").check()
  await file("extra.bin").check()
  await apply.click()
  await page.getByText(/Aceste fișiere s-au schimbat/).waitFor()
  assert.deepEqual(errors, [])
} finally {
  replies.close()
  process.stdin.pause()
  await browser.close()
}
