// REV-R09 (revizor, NECOMIS, sters dupa rulare) — H-L2-05: dupa o descoperire de catalog ESUATA (ex. procesul claude a expirat),
// mai incearca panoul vreodata pentru acelasi binding? Aparatul lui Sol (panelBundle + panelEntry), primul GET intoarce 500.
import assert from "node:assert/strict"
import test from "node:test"

import { chromium } from "@playwright/test"

import { buildPanelBundle } from "./_helpers/repair-r09/L2/_harness/panelBundle.mts"
import { panelEntrySource } from "./_helpers/repair-r09/L2/_harness/panelEntry.mts"

test("after a FAILED catalog discovery, reopening the menu or pressing Enter on a typed command retries discovery", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const script = await buildPanelBundle({ entry: panelEntrySource({ initialConversation: "draft" }), modules: {
    "./InlineChip": `const React = require("react"); exports.InlineChip = (props) => React.createElement("span", null, props.label, props.children);`,
  } })
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  await page.route("http://127.0.0.1/rev-panel", (route) => route.fulfill({ contentType: "text/html", body: '<div id="root" class="flex h-screen flex-col"></div>' }))
  await page.goto("http://127.0.0.1/rev-panel")
  await page.evaluate(() => {
    const values = new Map<string, string>()
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, String(value)), removeItem: (key: string) => values.delete(key),
    } })
  })
  await page.addScriptTag({ content: script })
  await page.waitForSelector("textarea", { timeout: 10_000 })
  // First GET fails (server 500 -> client "unavailable"); later GETs answer normally (the entry's own fake).
  await page.evaluate(() => {
    const previous = globalThis.fetch
    ;(globalThis as any).__gets = 0
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url).startsWith("/api/codevalanche-desktop/harness-commands") && (!init || !init.method || init.method === "GET")) {
        ;(globalThis as any).__gets += 1
        if ((globalThis as any).__gets === 1) return new Response("{}", { status: 500 })
      }
      return previous(url as never, init)
    }) as typeof fetch
  })
  const gets = () => page.evaluate(() => (globalThis as any).__gets as number)
  const textarea = page.locator("textarea")
  await textarea.click()
  await textarea.pressSequentially("/", { delay: 20 })
  await page.waitForFunction(() => (globalThis as any).__gets >= 1)
  await page.waitForTimeout(300)
  await textarea.fill("")
  await page.waitForTimeout(100)
  await textarea.pressSequentially("/", { delay: 20 })
  await page.waitForTimeout(400)
  const afterReopen = await gets()
  await textarea.fill("/compact ")
  await page.waitForTimeout(100)
  await textarea.press("Enter")
  await page.waitForTimeout(600)
  const afterEnter = await gets()
  const state = await page.evaluate(() => (globalThis as any).__panel.read())
  t.diagnostic(`catalog GETs after reopen=${afterReopen}, after Enter=${afterEnter}; runs=${JSON.stringify(state.runs)}; errors=${JSON.stringify(state.errors)}`)
  assert.ok(afterEnter > 1, `a failed discovery is never retried for this binding (GETs: ${afterEnter}); errors shown: ${JSON.stringify(state.errors)}`)
  assert.deepEqual(state.runs.map((run: { prompt: string }) => run.prompt), ["/compact "])
})
