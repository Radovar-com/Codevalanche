import { textsByLanguage } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { chromium, expect } from "@playwright/test"
import tailwind from "@tailwindcss/postcss"
import postcss from "postcss"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_TEST_REPO_ROOT, createCodevalancheStudioTranslatorStub } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_LOCALE_BUNDLE_RO } from "../helpers/localizedTexts.mts"
import { localImportApp } from "../_helpers/codevalancheImportAppFixture.mts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"

function importScript() {
  return buildCodevalancheChromiumBundle({
    stubsBySpec: { "next/navigation": "exports.useRouter=()=>({})" },
    stubsByModule: {
      "lib/localization/codevalancheLocalizationRuntime": createCodevalancheStudioTranslatorStub(CODEVALANCHE_LOCALE_BUNDLE_RO.messages, "ro") + `
        exports.getCodevalancheLocalizationSnapshot = exports.getCodevalancheLocalizationServerSnapshot =
          () => ({ translator, presentation: {locale:"ro", timeFormat:"24-hour", timeZone:"UTC"} })
        exports.useCodevalancheTextDirection = exports.readCodevalancheTextDirection = () => "ltr"`,
    },
    entry: `import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheDesktopImportSection} from "@/app/studio/settings/_components/CodevalancheDesktopImportSection"
      import {loadCodevalancheLocaleBundle} from "@/lib/localization/codevalancheLocaleBundleRegistry"
      // As the app does: the chosen language is loaded before the first draw.
      loadCodevalancheLocaleBundle("ro").then(() => createRoot(document.querySelector("main")).render(<CodevalancheDesktopImportSection canManage />))`,
  })
}

test("Chromium offers only the original source and rechecks an empty manual history", async () => {
  const script = await importScript()
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 760, height: 900 } })
    const errors: string[] = []
    const posts: unknown[] = []
    let checks = 0
    const unread = { available: false, conversationCount: 0, storagePath: null }
    const detected = [
      { ...localImportApp("t3-code"), ...unread, installed: true, unavailableReason: "shared-profile" },
      { ...localImportApp("synara"), ...unread, installed: false, unavailableReason: "shared-profile" },
      { ...localImportApp("orca"), ...unread, installed: true, unavailableReason: "detection-only" },
    ]
    const sources = [
      { sourceId: "codex", label: "Codex", installed: true, available: true, conversationCount: 2 },
      { ...localImportApp("zcode"), ...unread, installed: false, unavailableReason: "preview" },
      { sourceId: "cursor", label: "Cursor", installed: false, available: false, conversationCount: 0 },
      ...detected,
    ]
    page.on("pageerror", error => errors.push(error.message))
    await page.route("**/*", route => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== "http://import.test") return route.abort()
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="ro"><body><main style="padding:16px"></main></body></html>' })
      if (url.pathname.startsWith("/brand/import/")) return route.fulfill({ path: path.join(CODEVALANCHE_TEST_REPO_ROOT, "public", url.pathname) })
      if (url.search === "?apps=settings") return route.fulfill({ json: { ok: true, sources } })
      if (url.search === "?apps=zcode") return route.fulfill({ json: { ok: true, sources: [
        { ...sources[1], available: true, unavailableReason: null, conversationCount: checks++ },
      ] } })
      if (req.method() === "POST") {
        posts.push(req.postDataJSON())
        return route.fulfill({ json: { ok: true, runs: [{ sourceId: "codex", id: "run", messagesImported: 1 }] } })
      }
      return route.fulfill({ json: { ok: true, autosync: { enabled: false }, history: [] } })
    })
    await page.goto("http://import.test/")
    const file = path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/globals.css")
    const source = readFileSync(file, "utf8") + '\n@source "../components/ui";\n@source "../lib/ui";\n@source "./studio/settings/_components/CodevalancheDesktopImportSection.tsx";'
    await page.addStyleTag({ content: (await postcss([tailwind({ optimize: false })]).process(source, { from: file })).css })
    await page.addScriptTag({ content: script })
    const list = page.getByRole("list").filter({ hasText: detected[0]!.label })
    await expect(list.getByRole("listitem")).toHaveCount(3)
    for (const [index, { label }] of detected.entries()) {
      await expect(list.getByRole("listitem").nth(index).getByText(label, { exact: true })).toBeVisible()
    }
    await expect(list.getByRole("button")).toHaveCount(0)
    if (process.env.IMPORT_PROOF) await page.screenshot({ path: process.env.IMPORT_PROOF + ".png", fullPage: true })
    await expect(page.getByText("Poți importa din Codex.", { exact: true })).toBeVisible()
    await expect(page.getByRole("heading", { name: "Surse de import" })).toBeVisible()
    const sourcesGroup = page.getByRole("list", { name: "Surse de import" })
    const rows = sourcesGroup.getByRole("listitem")
    await expect(rows).toHaveCount(3)
    await expect(rows.nth(0)).toContainText("Codex")
    await expect(rows.nth(1)).toContainText("ZCode")
    await expect(rows.nth(2)).toContainText("Cursor")
    await expect(rows.nth(2).getByRole("button")).toHaveCount(0)
    await expect(sourcesGroup.getByText("Nu s-a sincronizat niciodată")).toHaveCount(0)
    await page.setViewportSize({ width: 400, height: 800 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 400)
    assert.equal(checks, 0)
    const check = page.getByRole("button", { name: /Verifică istoricul/ })
    await check.click()
    await expect(page.getByText(String(CODEVALANCHE_LOCALE_BUNDLE_RO.messages["settings.import.noConversationsFound"]))).toBeVisible()
    await check.click()
    await expect(check).toHaveCount(0)
    assert.equal(checks, 2)
    assert.deepEqual(posts, [])
    await page.getByRole("button", { name: String(CODEVALANCHE_LOCALE_BUNDLE_RO.messages["settings.import.importAll"]), exact: true }).click()
    await expect.poll(() => posts.length).toBe(1)
    assert.deepEqual(posts, [{ includeZcode: true }])
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})

test("manual history scope is localized with both excluded source labels", () => {
  assert.deepEqual(Object.keys(textsByLanguage("copy.importScope.")).sort(), [...CODEVALANCHE_UI_LOCALE_TAGS].sort())
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) assert.match(textsByLanguage("copy.importScope.")[locale]!["copy.importScope.t3"], /\{sources\}/u)
})

test("Chromium requires a fresh v2 preview after refusal and includes only the approved snapshot", async () => {
  const script = await importScript()
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 900 } })
    const errors: string[] = []
    const posts: unknown[] = []
    const source = { ...localImportApp("t3-code"), installed: false, available: false, conversationCount: 0 }
    let checks = 0
    page.on("pageerror", error => errors.push(error.message))
    await page.route("**/*", route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== "http://import.test") return route.abort()
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="ro"><body><main style="padding:16px"></main></body></html>' })
      if (url.pathname.startsWith("/brand/import/")) return route.fulfill({ path: path.join(CODEVALANCHE_TEST_REPO_ROOT, "public", url.pathname) })
      if (url.search === "?apps=settings") return route.fulfill({ json: { ok: true, manualT3: true, sources: [
        { ...source, unavailableReason: "shared-profile" },
      ] } })
      if (url.search === "?apps=t3-code") return route.fulfill({ json: { ok: true, manualT3: true,
        t3Preview: ["invalid", "a".repeat(64), "b".repeat(64)][checks++],
        sources: [{ ...source, available: true, conversationCount: 2 }],
      } })
      if (request.method() === "POST") {
        posts.push(request.postDataJSON())
        if (posts.length === 1) return route.fulfill({ status: 409, json: { ok: false, error: "private technical details" } })
        return route.fulfill({ json: { ok: true, runs: [{ sourceId: source.sourceId, id: "run", conversationsImported: 2, messagesImported: 5 }] } })
      }
      return route.fulfill({ json: { ok: true, autosync: { enabled: false }, history: [] } })
    })
    await page.goto("http://import.test/")
    const file = path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/globals.css")
    const css = readFileSync(file, "utf8") + '\n@source "../components/ui";\n@source "../lib/ui";\n@source "./studio/settings/_components/CodevalancheDesktopImportSection.tsx";'
    await page.addStyleTag({ content: (await postcss([tailwind({ optimize: false })]).process(css, { from: file })).css })
    await page.addScriptTag({ content: script })
    const t = CODEVALANCHE_LOCALE_BUNDLE_RO.messages
    const button = (label: unknown) => page.getByRole("button", { name: String(label), exact: true })
    const check = button(t["settings.import.checkHistory"])
    const all = button(t["settings.import.importAll"])
    await expect(check).toBeVisible()
    await expect(page.getByText(/Doar conversații încheiate/u)).toBeVisible()
    assert.equal(checks, 0)
    await check.click()
    await expect(page.getByText(String(t["settings.import.sourceUnavailable"]))).toBeVisible()
    await expect(all).toHaveCount(0)
    await check.click()
    await expect(all).toBeVisible()
    await expect(page.getByText(String(t["settings.import.manualLimit"]), { exact: false })).toBeVisible()
    if (process.env.IMPORT_PROOF) await page.screenshot({ path: process.env.IMPORT_PROOF + "-v2.png", fullPage: true })
    assert.deepEqual(posts, [])
    await button(t["common.import"]).first().click()
    await expect(check).toBeVisible()
    await expect(page.getByText("private technical details")).toHaveCount(0)
    await check.click()
    await all.click()
    await expect(check).toBeVisible()
    assert.deepEqual(posts, [{ sourceId: source.sourceId, t3Preview: "a".repeat(64) }, { t3Preview: "b".repeat(64) }])
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})
