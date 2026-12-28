import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createCodevalancheStudioTranslatorStub } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_AR, CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"

const shots = getEnvironment().ASTRA_SHOTS
for (const rtl of [false, true]) test(`an inert Mermaid image expands, zooms, pans and returns focus (${rtl ? "RTL" : "LTR"})`, async t => {
  const language = rtl ? "ar" : "en"
  const labels = rtl ? CODEVALANCHE_STUDIO_MESSAGES_AR : CODEVALANCHE_STUDIO_MESSAGES_EN
  const code = rtl ? "flowchart LR; A[هاتف]-->B[خادم]; B-->C[خريطة]; B-->D[نسخة]" :
    "flowchart LR; A[Phone]-->B[Server]; B-->C[Map]; B-->D[Backup]"
  const { page, errors } = await mountMotionRegression(t, {
    // Serve the installed browser distribution directly. The renderer still configures and sanitizes it.
    stubsBySpec: { mermaid:"exports.__esModule=true;exports.default=window.mermaid" },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization":createCodevalancheStudioTranslatorStub(labels, language) },
    entry: `
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioAssistantLiveVisual as Visual} from "@/app/studio/_components/CodevalancheStudioAssistantLiveVisual"
      const code = ${JSON.stringify(code)}
      window.showDiagram=()=>createRoot(document.getElementById("root")).render(
        <main className="min-h-screen bg-[var(--cv-bg)] p-3 text-[var(--cv-fg)]">
          <article className="cv-agent-response cv-response-body mx-auto max-w-2xl">
            <Visual className="language-mermaid" complete code={code}><code>{code}</code></Visual>
          </article>
        </main>)
      window.__ready=true
    `,
  }, { language, direction:rtl ? "rtl" : "ltr", viewport:{width:960,height:540} })
  page.setDefaultTimeout(4500)
  await page.emulateMedia({ reducedMotion:"reduce" })
  await page.addScriptTag({ path:fileURLToPath(new URL("mermaid.min.js", import.meta.resolve("mermaid"))) })
  await page.evaluate(() => Reflect.get(window, "showDiagram")())
  const image = page.getByTestId("studio-mermaid-image")
  const opener = page.getByRole("button", { name:labels["studio.message.player.fullscreen"] })
  const dialog = page.getByRole("dialog")
  const shot = async (name:string) => {
    if (shots) await page.screenshot({path:shots + "/" + name + ".png", animations:"disabled"})
  }
  for (const dark of [false, true]) {
    const previous = dark ? await image.getAttribute("src") : null
    await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), dark)
    await page.waitForFunction(old => {
      const img = document.querySelector<HTMLImageElement>('[data-testid="studio-mermaid-image"]')
      return img?.complete && img.naturalWidth > 0 && img.src !== old
    }, previous)
    for (const width of [960, 340]) {
      await page.setViewportSize({width,height:540})
      const name = `${language}-${dark ? "dark" : "light"}-${width}`
      if (!await opener.count()) { await shot("before-" + name); continue }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await shot("inline-" + name)
      await opener.press("Enter")
      await dialog.waitFor()
      const drawing = dialog.getByRole("img")
      await drawing.evaluate(el => (el as HTMLImageElement).decode())
      assert.equal(await drawing.getAttribute("src"), await image.getAttribute("src"))
      assert.equal(await dialog.locator("iframe, object, embed").count(), 0)
      const bounds = await dialog.boundingBox()
      assert.ok(bounds && bounds.width >= width - 1 && bounds.height >= 539)
      const plus = dialog.getByRole("button",{name:labels["studio.artifacts.zoomIn"]})
      const minus = dialog.getByRole("button",{name:labels["studio.artifacts.zoomOut"]})
      const initial = (await drawing.boundingBox())!
      await plus.click()
      await plus.click()
      const zoomed = (await drawing.boundingBox())!
      assert.ok(Math.abs(zoomed.width / initial.width - 1.5) < 0.01)
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
      await shot("after-" + name)
      await page.mouse.move(width/2, 270)
      await page.mouse.down()
      await page.mouse.move(width/2 + 55, 310, {steps:4})
      await page.mouse.up()
      const moved = (await drawing.boundingBox())!
      assert.ok(Math.abs(moved.x - zoomed.x - 55) <= 1 && Math.abs(moved.y - zoomed.y - 40) <= 1)
      await minus.click()
      assert.ok((await drawing.boundingBox())!.width < moved.width)
      await dialog.getByRole("button", {name:labels["studio.componentCopy.reset"]}).click()
      assert.deepEqual(await drawing.boundingBox(), initial)
      await page.keyboard.press("Escape")
      await dialog.waitFor({state:"detached"})
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-slot") === "dialog-trigger")
      assert.ok(await opener.evaluate(el => el === document.activeElement))
    }
  }
  assert.equal(await opener.count(), 1, "the rendered diagram needs a fullscreen trigger")
  assert.deepEqual(errors, [])
})
