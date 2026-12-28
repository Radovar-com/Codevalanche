// The first-run walk, read and driven by someone who does not use a mouse or
// English (contract CF16-onboarding). The real gate, window, cards, settings
// client, localization runtime and stylesheet run in Chromium; only the HTTP
// answers and the router are controlled.
import assert from "node:assert/strict"
import test, { after, before, type TestContext } from "node:test"
import AxeBuilder from "@axe-core/playwright"
import { build } from "esbuild"
import { chromium, type Browser, type Page } from "@playwright/test"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { CODEVALANCHE_LOCALE_BUNDLE_AR } from "../helpers/localizedTexts.mts"
import { CODEVALANCHE_LOCALE_BUNDLE_EN } from "../helpers/localizedTexts.mts"
import { CODEVALANCHE_LOCALE_BUNDLE_RO } from "../helpers/localizedTexts.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"

const COPY = {
  en: CODEVALANCHE_LOCALE_BUNDLE_EN.messages as Record<string, string>,
  ro: CODEVALANCHE_LOCALE_BUNDLE_RO.messages as Record<string, string>,
  ar: CODEVALANCHE_LOCALE_BUNDLE_AR.messages as Record<string, string>,
}
type Locale = keyof typeof COPY
const SLIDES = ["welcome", "appearance", "models", "project", "import", "task"] as const

let browser: Browser
let script = "", css = ""
before(async () => {
  const [result, sheet] = await Promise.all([build({
    stdin: { loader: "tsx", resolveDir: import.meta.dirname, contents: `
      import { createRoot } from "react-dom/client"
      import { CodevalancheOnboardingGate } from "../../app/studio/_components/onboarding/CodevalancheOnboardingGate"
      import { refreshCodevalancheSession } from "../../lib/codevalanche/session/useCodevalancheSession"
      import { fetchCodevalancheDesktopSettings, saveCodevalancheDesktopSettings } from "../../lib/desktop/settings/codevalancheDesktopSettingsClient"
      // The language changes as in Settings: a save through the app's own client, then the event.
      window.changeLanguage = async (uiLocale) => {
        const { settings } = await fetchCodevalancheDesktopSettings()
        const saved = await saveCodevalancheDesktopSettings({ ...settings, localization: { ...settings.localization, uiLocale } })
        window.dispatchEvent(new Event("codevalanche-desktop-settings-changed"))
        return saved.ok
      }
      refreshCodevalancheSession().then(() => createRoot(document.querySelector("main")).render(<><button id="behind">Studio</button><CodevalancheOnboardingGate /></>))
    ` },
    bundle: true, charset: "utf8", write: false, platform: "browser", jsx: "automatic",
    define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "router", setup(host) {
      host.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "router", namespace: "fixture" }))
      host.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "const router = { push() {}, refresh() {} }; export const useRouter = () => router; export const usePathname = () => '/studio'; export const useSearchParams = () => new URLSearchParams()" }))
    } }],
  }), onboardingBrowserCss()])
  script = result.outputFiles[0]!.text
  css = sheet
  browser = await chromium.launch({ headless: true })
})
after(async () => { await browser?.close() })

async function openWalk(t: TestContext, locale: Locale, theme: "light" | "dark" = "light", keychain = false) {
  const context = await browser.newContext({ locale: { en: "en-US", ro: "ro-RO", ar: "ar-EG" }[locale], viewport: { width: 1280, height: 800 }, colorScheme: theme, reducedMotion: "reduce" })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(8_000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  // A new install: no settings file yet, so the language is the computer's.
  const disk = { settings: createDefaultCodevalancheDesktopSettings(), revision: 1 }
  await page.route("**/*", (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === "/studio") return route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="en" class="${theme === "dark" ? "dark" : ""}"><title>Codevalanche</title><style>${css}\nhtml, body { height: 100% }</style><main></main></html>` })
    if (path.endsWith("/session")) return route.fulfill({ json: { ok: true, session: { tenantId: "fixture", userId: "guest", isGuest: true } } })
    if (path === "/api/codevalanche/workspaces") return route.fulfill({ json: { ok: true, workspaces: [] } })
    if (path === "/api/codevalanche-desktop/settings") {
      if (request.method() === "PUT") {
        // Like the real service: a save made from an older document is refused, and the app makes it again on the current one.
        const from = request.headers()["x-codevalanche-settings-revision"]
        if (from && from !== `r${disk.revision}`) return route.fulfill({ status: 409, json: { settings: disk.settings, ok: false,
          error: "settings_revision_conflict", source: "file", loadState: "file", writable: true, runtimeInventoryPending: false, revision: `r${disk.revision}` } })
        const sent = request.postDataJSON()
        disk.settings = sent.settings ?? sent
        disk.revision += 1
      }
      return route.fulfill({ json: { settings: disk.settings, ok: true, error: null,
        ...(disk.revision === 1 ? { source: "default", loadState: "missing_file" } : { source: "file", loadState: "file" }), writable: true,
        runtimeInventoryPending: false, revision: `r${disk.revision}` } })
    }
    return route.fulfill({ status: 404, json: { ok: false } })
  })
  await page.addInitScript((secureSecrets) => { Object.assign(window, { codevalancheDesktop: { enabled: true, capabilities: { secureSecrets }, secrets: {
    list: async () => ({ ok: true, secrets: [] }), set: async () => ({ ok: false }), delete: async () => ({ ok: false }),
  } } }) }, keychain)
  await page.goto("http://fixture.invalid/studio")
  await page.addScriptTag({ content: script })
  return { page, errors, disk }
}

const overlay = (page: Page) => page.getByTestId("codevalanche-onboarding-overlay")
async function onSlide(page: Page, slide: (typeof SLIDES)[number], locale: Locale) {
  await page.waitForFunction(([slide, locale]) => document.documentElement.lang === locale
    && document.querySelector(`[data-testid=codevalanche-onboarding-rail-${slide}]`)?.getAttribute("aria-current") === "step", [slide, locale] as const)
  // The effects of that render (focus, keyboard listener) run after it is painted.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
}

async function toModels(page: Page, locale: Locale) {
  for (const slide of ["welcome", "appearance"] as const) {
    await onSlide(page, slide, locale)
    await page.keyboard.press("Enter")
  }
  await onSlide(page, "models", locale)
}

/** Everything the walk shows or announces, one entry per text node or name. */
const words = (page: Page) => overlay(page).evaluate((root) => {
  const found: string[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) found.push(walker.currentNode.textContent!.trim())
  for (const element of root.querySelectorAll("*")) for (const name of ["aria-label", "placeholder", "title", "alt"]) {
    const value = element.getAttribute(name)?.trim()
    if (value) found.push(value)
  }
  return [...new Set(found.filter(Boolean))]
})
/** English product sentences that the shown language words differently. */
const untranslated = (locale: Locale) => {
  const known = new Set(Object.values(COPY[locale]))
  return new Set(Object.values(COPY.en).flatMap((text) => typeof text === "string" && !known.has(text) ? [text.trim()] : []))
}

const onCard = (page: Page) => page.evaluate(() => {
  const active = document.activeElement
  const card = document.querySelector("[data-testid^=codevalanche-onboarding-card-]")
  return active !== null && active === card
})
async function violations(page: Page) {
  const result = await new AxeBuilder({ page }).include("[data-testid=codevalanche-onboarding-overlay]")
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()
  assert.ok([...result.passes, ...result.incomplete, ...result.violations].some((rule) => rule.id === "color-contrast"), "contrast is part of the check")
  return result.violations.map((rule) => ({ id: rule.id, nodes: rule.nodes.map((node) => `${node.html.slice(0, 160)} ${node.any[0]?.message ?? ""}`) }))
}

for (const [locale, theme] of [["ro", "light"], ["ar", "dark"]] as const) {
  test(`a first run in ${locale} is walked with the keyboard alone, every step named, translated and accessible (${theme})`, async (t) => {
    const { page, errors, disk } = await openWalk(t, locale, theme)
    const copy = COPY[locale], english = untranslated(locale)
    const dialog = page.getByRole("dialog", { name: copy["studio.onboarding.dialogTitle"]!, exact: true })
    await dialog.waitFor()
    for (const [index, slide] of SLIDES.entries()) {
      await onSlide(page, slide, locale)
      assert.equal(await onCard(page), true, `${slide}: focus lands on the new card, before its first button`)
      const step = copy["studio.onboarding.stepLabel"]!.replace("{position}", String(index + 1)).replace("{count}", String(SLIDES.length))
        .replace("{title}", copy[`studio.onboarding.${slide}.rail`]!).replace("{status}", copy["studio.remaining.currentStep"]!)
      assert.equal(await page.getByTestId(`codevalanche-onboarding-rail-${slide}`).getAttribute("aria-label"), step)
      assert.match(step, /\S [-—] \S/u, "the step's state is a separate word from its title")
      const shown = await words(page)
      assert.deepEqual(shown.filter((text) => english.has(text)), [], `${slide}: no English copy is left`)
      if (slide === "models") {
        // The fixture's inventory read fails; what it answered may stay on the technical line, never in the sentence.
        const status = overlay(page).locator("[data-testid^=codevalanche-onboarding-model-status-] > span").first()
        assert.equal(await status.innerText(), copy["studio.onboarding.models.status.readFailed"]!.replace("{reason}", copy["studio.onboarding.cause.unknown"]!))
      }
      assert.deepEqual(await violations(page), [], `${slide}: no accessibility violation`)
      await page.keyboard.press("Enter")
    }
    await dialog.waitFor({ state: "detached" })
    assert.equal(await page.evaluate(() => document.documentElement.dir), locale === "ar" ? "rtl" : "ltr")
    const progress = disk.settings.onboarding?.progress
    assert.equal(progress?.status, "completed")
    assert.deepEqual(progress?.visitedStepIds, [...SLIDES])
    assert.deepEqual(errors, [])
  })
}

test("Tab never leaves the walk, and Escape keeps the place for later", async (t) => {
  const { page, errors, disk } = await openWalk(t, "ro")
  await toModels(page, "ro")
  const stops = new Set<string>()
  for (let press = 0; press < 40; press += 1) {
    await page.keyboard.press("Tab")
    const stop = await overlay(page).evaluate((root) => {
      const active = document.activeElement as HTMLElement
      return root.contains(active) ? active.dataset.testid ?? active.getAttribute("aria-label") ?? active.tagName : null
    })
    assert.notEqual(stop, null, "focus left the walk")
    stops.add(stop!)
  }
  for (const control of ["continue", "back", "skip", "close"]) assert.ok(stops.has(`codevalanche-onboarding-${control}`), `${control} is reachable by keyboard`)
  // On Close its label is showing; it does not take the key for itself.
  await page.getByTestId("codevalanche-onboarding-close").focus()
  await page.getByRole("tooltip").waitFor({ state: "attached" })
  await page.keyboard.press("Escape")
  await overlay(page).waitFor({ state: "detached" })
  assert.equal(disk.settings.onboarding?.progress.status, "dismissed")
  assert.equal(disk.settings.onboarding?.progress.currentStepId, "models")
  assert.deepEqual(errors, [])
})

test("the language changing in the middle of the walk keeps the step, the typed key and the caret", async (t) => {
  const { page, errors } = await openWalk(t, "en", "light", true)
  await toModels(page, "en")
  await page.getByRole("radio", { name: COPY.en["studio.onboarding.models.apiKey.title"]! }).focus()
  await page.keyboard.press("Space")
  const key = page.getByTestId("codevalanche-onboarding-api-key-input")
  await key.fill("sk-draft")
  assert.equal(await page.evaluate("changeLanguage('ar')"), true)
  await onSlide(page, "models", "ar")
  assert.equal(await key.getAttribute("aria-label"), COPY.ar["studio.onboarding.models.apiKey.inputLabel"])
  await page.keyboard.type("-kept")
  assert.equal(await key.inputValue(), "sk-draft-kept")
  assert.equal(await page.evaluate(() => document.documentElement.dir), "rtl")
  assert.deepEqual(errors, [])
})
