// Changing the interface language inside Settings (contract CF17-live-locale).
// The real Settings window, language selector, localization runtime, settings
// client and language bundles run in Chromium; only the HTTP answers are
// controlled. A live language change must translate the open window, keep every
// unfinished draft, and leave focus on the control the person used.
import assert from "node:assert/strict"
import test, { after, before, type TestContext } from "node:test"
import { build } from "esbuild"
import { chromium, type Browser, type Page } from "@playwright/test"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { CODEVALANCHE_LOCALE_BUNDLE_AR } from "../helpers/localizedTexts.mts"
import { CODEVALANCHE_LOCALE_BUNDLE_EN } from "../helpers/localizedTexts.mts"
import { CODEVALANCHE_LOCALE_BUNDLE_RO } from "../helpers/localizedTexts.mts"

const EN = CODEVALANCHE_LOCALE_BUNDLE_EN.messages as Record<string, string>
const RO = CODEVALANCHE_LOCALE_BUNDLE_RO.messages as Record<string, string>
const AR = CODEVALANCHE_LOCALE_BUNDLE_AR.messages as Record<string, string>
const DRAFT = "The list jumps when I scroll.\nȘi se vede greu: عرض 100%"
type Settings = ReturnType<typeof createDefaultCodevalancheDesktopSettings>

let browser: Browser
let script = ""
before(async () => {
  const result = await build({
    stdin: { loader: "tsx", resolveDir: import.meta.dirname, contents: `
      import { useState } from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioSettingsDialog } from "../../app/studio/_components/CodevalancheStudioSettingsDialog"
      import { refreshCodevalancheSession } from "../../lib/codevalanche/session/useCodevalancheSession"
      function Studio() {
        const [open, setOpen] = useState(true)
        return <CodevalancheStudioSettingsDialog open={open} initialSection="general" onOpenChange={setOpen}
          returnFocusRef={{ current: null }} workspaces={[]} selectedWorkspace={null} projectId={null} boundProjectId={null} />
      }
      refreshCodevalancheSession().then(() => createRoot(document.querySelector("main")).render(<Studio />))
    ` },
    bundle: true, loader: { ".css": "empty", ".module.css": "empty" }, charset: "utf8", write: false, platform: "browser", jsx: "automatic",
    define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
  })
  script = result.outputFiles[0]!.text
  browser = await chromium.launch({ headless: true })
})
after(async () => { await browser?.close() })

async function openSettings(t: TestContext) {
  const page = await browser.newPage({ locale: "en-US" })
  t.after(() => page.close())
  page.setDefaultTimeout(8_000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const disk: { settings: Settings; revision: number; writes: Settings[]; refuse: boolean; hold: Promise<void> | null } = {
    settings: createDefaultCodevalancheDesktopSettings(), revision: 1, writes: [], refuse: false, hold: null,
  }
  await page.route("**/*", async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === "/studio") return route.fulfill({ contentType: "text/html", body: "<html lang=en><main></main></html>" })
    if (path.endsWith("/session")) return route.fulfill({ json: { ok: true, session: { tenantId: "fixture", userId: "guest", isGuest: true } } })
    if (path === "/api/codevalanche-desktop/settings") {
      if (request.method() === "PUT") {
        const sent = request.postDataJSON()
        disk.writes.push(sent.settings ?? sent)
        await disk.hold
        if (disk.refuse) return route.fulfill({ status: 500, json: { ok: false, error: "settings_write_failed" } })
        disk.settings = disk.writes.at(-1)!
        disk.revision += 1
      }
      return route.fulfill({ json: { settings: disk.settings, ok: true, error: null, source: "file", loadState: "file", writable: true,
        runtimeInventoryPending: false, revision: `r${disk.revision}` } })
    }
    return route.fulfill({ status: 404, json: { ok: false } })
  })
  await page.goto("http://fixture.invalid/studio")
  await page.addScriptTag({ content: script })
  const language = page.getByTestId("playlist-settings-language-trigger")
  await language.waitFor().catch((error) => { assert.deepEqual(errors, []); throw error })
  assert.equal(await language.getAttribute("aria-label"), EN["settings.language.label"])
  return { page, errors, disk, language, choose: async (tag: string) => {
    await language.click()
    await page.getByTestId(`playlist-settings-language-option-${tag}`).click()
  } }
}

const shown = (page: Page, tag: string) => page.waitForFunction((tag) => document.documentElement.lang === tag, tag)
const focused = (page: Page) => page.evaluate(() => {
  const active = document.activeElement as HTMLElement | null
  // An open-and-closed menu's trigger also has a generated id; its own name says more.
  return (active?.id.startsWith("radix-") ? null : active?.id) || active?.dataset.testid || active?.tagName || null
})
const searchFocused = (page: Page) => page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.type === "search")
async function openFeedback(page: Page) {
  await page.locator("#codevalanche-settings-tab-about").click()
  await page.getByTestId("settings-subtab-help").click()
  const description = page.locator("#codevalanche-feedback-description")
  await description.waitFor()
  return description
}

test("choosing a language translates the open window at once and saves only the language", async (t) => {
  const { page, disk, language, choose, errors } = await openSettings(t)
  const before = structuredClone(disk.settings)
  await choose("ro")
  await shown(page, "ro")
  await page.getByRole("heading", { name: RO["settings.languageAndTime.title"]!, exact: true }).waitFor()
  assert.equal(await language.getAttribute("aria-label"), RO["settings.language.label"])
  assert.equal(await page.getByRole("navigation", { name: RO["settings.navigation.settingsSections"]!, exact: true }).count(), 1)
  assert.equal(await page.getByText(EN["settings.language.label"]!, { exact: true }).count(), 0, "no row keeps the old language")
  assert.equal(disk.writes.length, 1)
  assert.deepEqual(disk.settings, { ...before, localization: { ...before.localization, uiLocale: "ro" } })
  assert.deepEqual(errors, [])
})

test("an unfinished feedback report survives the language change, and its form speaks the new language", async (t) => {
  const { page, choose, errors } = await openSettings(t)
  const description = await openFeedback(page)
  await page.locator("#codevalanche-feedback-type").click()
  await page.getByRole("option", { name: EN["settings.feedback.categories.featureRequest.label"]!, exact: true }).click()
  await description.fill(DRAFT)
  await page.locator("#codevalanche-settings-tab-general").click()
  await choose("ro")
  await shown(page, "ro")
  await openFeedback(page)
  assert.equal(await description.inputValue(), DRAFT)
  assert.equal(await page.locator("#codevalanche-feedback-type").innerText(), RO["settings.feedback.categories.featureRequest.label"])
  assert.equal(await page.locator("label[for=codevalanche-feedback-description]").innerText(), RO["settings.feedback.shortDescription"])
  assert.equal(await page.getByTestId("codevalanche-provide-feedback").getByRole("heading", { level: 2 }).innerText(), RO["settings.feedback.title"])
  assert.deepEqual(errors, [])
})

test("a language changed elsewhere while the person types keeps the words, the caret and the focus", async (t) => {
  const { page, disk, errors } = await openSettings(t)
  const description = await openFeedback(page)
  await description.fill(DRAFT)
  await description.evaluate((area: HTMLTextAreaElement) => { area.focus(); area.setSelectionRange(8, 8) })
  disk.settings = { ...disk.settings, localization: { ...disk.settings.localization, uiLocale: "ar" } } as Settings
  disk.revision += 1
  await page.evaluate(() => window.dispatchEvent(new Event("codevalanche-desktop-settings-changed")))
  await shown(page, "ar")
  await page.getByText(AR["settings.feedback.shortDescription"]!, { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.dir), "rtl")
  await page.keyboard.type("really ")
  assert.equal(await focused(page), "codevalanche-feedback-description")
  assert.equal(await description.inputValue(), `${DRAFT.slice(0, 8)}really ${DRAFT.slice(8)}`)
  assert.equal(disk.writes.length, 0, "a language read back from disk is not written again")
  assert.deepEqual(errors, [])
})

test("a display name typed while the language is being saved is kept and saved after it", async (t) => {
  const { page, disk, choose, errors } = await openSettings(t)
  let release = () => {}
  disk.hold = new Promise((resolve) => { release = resolve })
  await choose("ro")
  await page.waitForFunction(() => document.querySelector<HTMLButtonElement>("[data-testid=playlist-settings-language-trigger]")?.disabled)
  const name = page.getByLabel(EN["settings.surface.fullName"]!, { exact: true })
  await name.fill("Ana Maria")
  disk.hold = null
  const secondSave = page.waitForResponse((response) => response.request().method() !== "GET" && (response.request().postData() ?? "").includes("Ana Maria"))
  release()
  await shown(page, "ro")
  await page.waitForFunction(() => [...document.querySelectorAll("input")].some((field) => field.value === "Ana Maria"))
  await secondSave
  assert.equal(disk.writes.length, 2)
  assert.match(JSON.stringify(disk.settings.profile), /Ana Maria/u)
  assert.equal(disk.settings.localization?.uiLocale, "ro", "the later save does not undo the language")
  assert.equal(await focused(page), "codevalanche-profile-full-name", "a finished save never takes focus from the field in use")
  assert.deepEqual(errors, [])
})

test("the keyboard alone changes the language, and focus stays on the selector", async (t) => {
  const { page, disk, language, errors } = await openSettings(t)
  let release = () => {}
  disk.hold = new Promise((resolve) => { release = resolve })
  await language.focus()
  await page.keyboard.press("Enter")
  await page.getByTestId("playlist-settings-language-option-ro").waitFor()
  // The list opens on its search: the words go there, and Enter takes the first language found.
  assert.equal(await searchFocused(page), true)
  await page.keyboard.type("Rom")
  assert.equal(await page.getByRole("menuitemradio").first().getAttribute("data-testid"), "playlist-settings-language-option-ro")
  await page.keyboard.press("Enter")
  // The save outlives the list, so the list closes onto a selector that is still disabled.
  await page.getByRole("menu").waitFor({ state: "detached" })
  assert.equal(await language.isDisabled(), true)
  disk.hold = null
  release()
  await shown(page, "ro")
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("[data-testid=playlist-settings-language-trigger]")?.disabled)
  assert.equal(disk.settings.localization?.uiLocale, "ro")
  assert.equal(await focused(page), "playlist-settings-language-trigger", "the person is still on the selector")
  assert.deepEqual(errors, [])
})

test("a save that ends while another list is open leaves the person in that list", async (t) => {
  const { page, disk, choose, errors } = await openSettings(t)
  let release = () => {}
  disk.hold = new Promise((resolve) => { release = resolve })
  await choose("ro")
  await openFeedback(page)
  await page.locator("#codevalanche-feedback-type").click()
  const inList = () => page.waitForFunction(() => document.activeElement?.closest("[role=listbox]") !== null, undefined, { timeout: 2_000 })
  await inList()
  disk.hold = null
  release()
  await shown(page, "ro")
  await page.getByRole("option", { name: RO["settings.feedback.categories.featureRequest.label"]!, exact: true }).waitFor()
  await inList()
  assert.deepEqual(errors, [])
})

test("a language that could not be saved is not shown as chosen, and the draft stays", async (t) => {
  const { page, disk, language, choose, errors } = await openSettings(t)
  const description = await openFeedback(page)
  await description.fill(DRAFT)
  await page.locator("#codevalanche-settings-tab-general").click()
  const chosen = await language.innerText()
  disk.refuse = true
  await choose("ro")
  await page.getByText(EN["settings.dialog.operationFailedPlain"]!, { exact: false }).first().waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.lang), "en")
  assert.equal(await language.innerText(), chosen)
  await openFeedback(page)
  assert.equal(await description.inputValue(), DRAFT)
  assert.deepEqual(errors, [])
})

test("the language list is searched by any of a language's names, and leads with the chosen one", async (t) => {
  const { page, language, disk, errors } = await openSettings(t)
  const rows = () => page.getByRole("menuitemradio").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.testid!.replace("playlist-settings-language-option-", "")))
  await language.click()
  assert.equal(await searchFocused(page), true, "the search is ready to type in")
  const search = page.getByRole("searchbox", { name: EN["settings.language.search"]!, exact: true })
  assert.equal((await rows()).length, 67, "every language and the system one")
  assert.equal((await rows())[0], "system")
  assert.match(await page.getByTestId("playlist-settings-language-option-ja").innerText(), /Japanese\s*日本語/u)
  for (const [typed, tag] of [["romana", "ro"], ["POLSKI", "pl"], ["日本", "ja"], ["turkce", "tr"], ["tieng viet", "vi"], ["ozbek", "uz"], ["עבר", "he"], ["japanese", "ja"]] as const) {
    await search.fill(typed)
    assert.equal((await rows())[0], tag, typed)
  }
  await search.fill("zzzz")
  await page.getByText(EN["settings.language.noMatch"]!, { exact: true }).waitFor()
  await page.keyboard.press("Enter")
  assert.equal(disk.writes.length, 0, "Enter with nothing found chooses nothing")
  await search.fill("")
  await page.keyboard.press("ArrowDown")
  assert.equal(await focused(page), "playlist-settings-language-option-system")
  await page.keyboard.type("d")
  assert.equal(await searchFocused(page), true, "a letter typed in the list continues the search")
  assert.equal(await search.inputValue(), "d")
  await search.fill("")
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("ArrowUp")
  assert.equal(await searchFocused(page), true)
  await page.keyboard.press("Escape")
  await page.getByRole("menu").waitFor({ state: "detached" })
  assert.equal(await language.isVisible(), true, "Escape closes the list, not Settings")
  // The closed list hands the focus back a moment after it leaves the page.
  await page.waitForFunction(() => (document.activeElement as HTMLElement | null)?.dataset.testid === "playlist-settings-language-trigger")

  // The fixture has no stylesheet, so the list is narrowed until the row is on screen.
  await language.click()
  await page.keyboard.type("hebrew")
  await page.getByTestId("playlist-settings-language-option-he").click()
  await shown(page, "he")
  await language.click()
  assert.deepEqual((await rows()).slice(0, 2), ["system", "he"])
  // Someone who cannot read the interface still finds their own language.
  await page.keyboard.type("romana")
  assert.equal((await rows())[0], "ro")
  assert.deepEqual(errors, [])
})
