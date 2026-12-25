import assert from "node:assert/strict"
import test, { after } from "node:test"
import { chromium, type Browser } from "@playwright/test"
import { buildCodevalancheChromiumBundle, createCodevalancheStudioTranslatorStub } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_LOCALE_BUNDLE_EN } from "../../lib/localization/bundles/en.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN as copy } from "../../lib/localization/bundles/enSettings.ts"

let browser: Browser | undefined
after(async () => { await browser?.close() })

// The engine keeps and sends the last 50 runs: codevalanche-conversation-import/src/engine_sync.rs:299-301, codevalanche-conversations/src/imports/mod.rs:231-258.
const run = (index: number) => ({ id: `run-${index}`, sourceId: "codex", mode: "manual", startedAt: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString(), messagesImported: index, error: null })

async function openHistory(t: test.TestContext, engine: { statusFails: boolean; history: unknown[] }) {
  browser ??= await chromium.launch({ headless: true })
  const page = await browser.newPage({ locale: "en-US" })
  t.after(() => page.close())
  page.setDefaultTimeout(5000)
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "next/navigation": "exports.useRouter=()=>({})" },
    stubsByModule: {
      "lib/localization/codevalancheLocalizationRuntime": createCodevalancheStudioTranslatorStub(CODEVALANCHE_LOCALE_BUNDLE_EN.messages, "en") + `
        exports.getCodevalancheLocalizationSnapshot = exports.getCodevalancheLocalizationServerSnapshot =
          () => ({ translator, presentation: {locale:"en", timeFormat:"24-hour", timeZone:"UTC"} })
        exports.useCodevalancheTextDirection = exports.readCodevalancheTextDirection = () => "ltr"`,
    },
    entry: `import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheDesktopImportSection} from "@/app/studio/settings/_components/CodevalancheDesktopImportSection"
      createRoot(document.querySelector("main")).render(<CodevalancheDesktopImportSection canManage />)`,
  })
  await page.route("**/*", route => {
    const url = new URL(route.request().url())
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: "<main></main>" })
    if (url.pathname.endsWith("/import/sources")) return route.fulfill({ json: { ok: true, sources: [{ sourceId: "codex", label: "Codex", installed: true, available: true, conversationCount: 2 }] } })
    if (url.pathname.endsWith("/import/status")) return engine.statusFails
      ? route.fulfill({ status: 500, json: { ok: false, error: "import state unavailable" } }) // imports/http.rs:278
      : route.fulfill({ json: { ok: true, autosync: { enabled: false, updatedAt: null }, sources: {}, mappedConversationCount: 0, releasedConversationCount: 0, history: engine.history } })
    return route.fulfill({ status: 404, body: "" })
  })
  await page.goto("http://import.test/")
  await page.addScriptTag({ content: script })
  await page.getByRole("button", { name: copy["settings.import.importHistory"] }).click()
  return page
}

test("an import history that could not be read is a failure with Retry, not 'No imports yet'", async t => {
  const engine = { statusFails: true, history: [run(1)] as unknown[] }
  const page = await openHistory(t, engine)
  const history = page.locator("section").filter({ has: page.getByRole("button", { name: copy["settings.import.importHistory"] }) })
  await history.getByRole("button", { name: "Retry", exact: true }).waitFor()
  assert.equal(await history.getByText(copy["settings.import.noImportsYet"]).count(), 0)
  engine.statusFails = false
  await history.getByRole("button", { name: "Retry", exact: true }).click()
  await history.locator('[title="' + run(1).startedAt + '"]').waitFor()
  assert.equal(await page.getByRole("alert").count(), 0)
})

test("a computer that never imported still reads 'No imports yet'", async t => {
  const page = await openHistory(t, { statusFails: false, history: [] })
  await page.getByText(copy["settings.import.noImportsYet"]).waitFor()
  assert.equal(await page.getByRole("alert").count(), 0)
})

test("the import history lists every run the engine keeps and counts all of them", async t => {
  const page = await openHistory(t, { statusFails: false, history: Array.from({ length: 50 }, (_, index) => run(50 - index)) })
  await page.locator('[title="' + run(50).startedAt + '"]').waitFor()
  assert.equal(await page.locator('[title^="2026-"]').count(), 50)
  assert.match(await page.getByRole("button", { name: copy["settings.import.importHistory"] }).innerText(), /\(50\)/u)
})
