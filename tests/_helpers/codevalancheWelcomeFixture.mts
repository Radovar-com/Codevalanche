import assert from "node:assert/strict"
import { after, type TestContext } from "node:test"
import { chromium, type Browser, type Page } from "playwright"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ICON_STUB } from "./codevalancheChromiumComponentBundle.mts"

// One immutable script and Chromium process per suite. Each mount owns a
// separate browser context, storage, React tree and simulated account bridge.
export function createWelcomeFixture(entry: string, stubsBySpec: Record<string, string>) {
  let browser: Promise<Browser> | undefined
  let script: Promise<string> | undefined
  after(async () => { if (browser) await (await browser).close() })

  return async (t: TestContext, prepare: (page: Page) => Promise<void>) => {
    browser ??= chromium.launch({ headless: true, args: ["--disable-gpu", "--disable-gpu-shader-disk-cache"] })
    script ??= buildCodevalancheChromiumBundle({
      entry: 'globalThis.process.env.NODE_ENV = "development";\n' + entry,
      stubsBySpec: {
        "@/components/ui/icons": CODEVALANCHE_ICON_STUB,
        "lucide-react": CODEVALANCHE_ICON_STUB,
        "next/navigation": "exports.useSearchParams = () => new URLSearchParams();",
        "@/app/studio/_components/codevalancheStudioPageHeartbeatModel.ts":
          "exports.markCodevalancheStudioDocumentLeaving = () => {}; exports.reportCodevalancheStudioAwaitingChoice = () => {};",
        "@/lib/localization/codevalancheSettingsLocalization": "exports.translateCodevalancheSettings = key => key;",
        ...stubsBySpec,
      },
      stubsByModule: {
        "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection = () => document.documentElement.dir || "ltr";',
      },
    })
    const [instance, source] = await Promise.all([browser, script])
    const page = await instance.newPage()
    const pageErrors: string[] = []
    t.after(async () => {
      await page.close()
      assert.deepEqual(pageErrors, [], "the Welcome must not throw")
    })
    page.on("pageerror", error => pageErrors.push(error.stack || error.message))
    await page.setContent('<div id="root"></div>')
    await prepare(page)
    await page.addScriptTag({ content: source })
    assert.deepEqual(pageErrors, [], "the Welcome must load before testing the bridge")
    return { page, pageErrors }
  }
}

export async function startWelcome(page: Page) {
  await page.getByTestId("codevalanche-first-run-start").click()
  await page.getByTestId("codevalanche-welcome-window").waitFor()
}
