import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"

test("large collapsed history remains searchable and selectable without paying layout for every line", async t => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(), loader: "tsx",
      contents: `
        import { createRoot } from "react-dom/client"
        import { CodevalancheStudioTranscriptCollapsedHistory as History } from "./app/studio/_components/transcript/CodevalancheStudioTranscriptCollapsedHistory"
        const turns = Array.from({length: 3200}, (_, i) => ({ id: "" + i, role: "user", title: "You", body: "Line " + i + " end" }))
        createRoot(document.querySelector("main")).render(<History turns={turns} onShowEarlier={() => {}} onShowAll={() => {}} />)
      `,
    },
    bundle: true, charset: "utf8", write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "history-fixture",
      setup(build) {
        build.onResolve({ filter: /^@\// }, args => ({ path: args.path, namespace: "fixture" }))
        build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: "export const Button=()=>null, LoadingState=()=>null, translateCodevalancheStudio=k=>k",
        }))
      },
    }],
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`<style>.relative{position:relative}.absolute{position:absolute}.w-px{width:1px}.h-px{height:1px}.overflow-hidden{overflow:hidden}</style><main></main>`)
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  const region = page.getByRole("region")
  await region.waitFor({ state: "attached" })
  const skipped = await region.evaluate(async el => {
    for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame)
    return !el.firstElementChild!.checkVisibility({ contentVisibilityAuto: true })
  })
  const result = await region.evaluate(el => {
    const found = (window as Window & { find(text: string): boolean }).find("Line 1599 end")
    const selection = window.getSelection()!
    selection.selectAllChildren(el)
    return { found, selected: selection.toString() }
  })
  assert.ok(result.found)
  assert.match(result.selected, /Line 0 end[\s\S]*Line 3199 end/)
  assert.ok(skipped, "layout of offscreen history should be skipped until requested")
})
