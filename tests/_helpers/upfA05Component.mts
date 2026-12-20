import type { TestContext } from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "./codevalancheChromiumComponentBundle.mts"

/** Real components, synthetic origin/profile, and GPU disabled for the isolated A05 lane. */
export function createA05Mount({
  reuseBundles = false,
  build = buildCodevalancheChromiumBundle,
  launch = () => chromium.launch({ headless: true, args: ["--disable-gpu", "--disable-software-rasterizer"] }),
} = {}) {
  const scripts = new Map<string, Promise<string>>()
  function fixtureBundle(entry: string, stubsByModule: Record<string, string>) {
    const stubs: Record<string, string> = {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=>document.documentElement.dir===\"rtl\"?\"rtl\":\"ltr\";",
      ...stubsByModule,
    }
    const input = { entry, stubsByModule: stubs }
    if (!reuseBundles) return build(input)
    const key = JSON.stringify([entry, Object.keys(stubs).sort().map(name => [name, stubs[name]])])
    const cached = scripts.get(key)
    if (cached) return cached
    const pending = build(input).catch(error => {
      scripts.delete(key)
      throw error
    })
    scripts.set(key, pending)
    return pending
  }

  return async function mountA05(t: TestContext, entry: string, viewport = { width: 1800, height: 680 }, stubsByModule: Record<string, string> = {}, initScript?: string) {
    const script = await fixtureBundle(entry, stubsByModule)
    const browser = await launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport })
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    await page.route("http://upf-a05.test/", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html><body style="margin:0"><div id="root"></div></body></html>' }))
    await page.goto("http://upf-a05.test/")
    if (initScript) await page.evaluate(initScript)
    await page.addScriptTag({ content: script })
    if (errors.length > 0) throw new Error(`A05 fixture setup failed: ${errors.join("; ")}`)
    return { page, errors }
  }
}

export const mountA05 = createA05Mount()
