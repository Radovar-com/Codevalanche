import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"

test("browser policy retains the same General control, selection and focus on a blocked request and save", async t => {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: import.meta.dirname, contents: `
      import { createRoot } from "react-dom/client"
      import { CodevalancheDesktopSettingsPanel } from "../../app/studio/settings/_components/CodevalancheDesktopSettingsPanel"
      const root = createRoot(document.querySelector("main"))
      window.show = (activeSection, isSaving) => root.render(
        <CodevalancheDesktopSettingsPanel
          sectionPolicy={{ platform: "browser", pcSections: [] }} activeSection={activeSection}
          projectId={null} boundProjectId={null} result={null} workspaceId={null} workspaceName={null}
          isLoading={false} isSaving={isSaving} error={null} notice={null} onSectionChange={() => {}}
          browserGeneralContent={<input id="viewer" data-request={activeSection} disabled={isSaving} />}
        />)
      window.show("general", false)
    ` },
    bundle: true, loader: { ".css": "empty", ".module.css": "empty" }, charset: "utf8", write: false, platform: "browser", jsx: "automatic",
    define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.route("**/*", route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: "text/html", body: "<main></main>" })
    : route.fulfill({ status: 404, json: { ok: false } }))
  await page.goto("http://fixture.invalid/studio")
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  const viewer = page.locator("#viewer")
  await viewer.fill("reader locale")
  const original = await viewer.elementHandle()
  await viewer.evaluate((el: HTMLInputElement) => el.setSelectionRange(2, 6))
  const show = (section: string, saving: boolean) => page.evaluate(([section, saving]) => {
    const host = window as unknown as { show(section: string, saving: boolean): void }
    host.show(section, saving)
  }, [section, saving] as const)
  await show("providers", false)
  await page.locator('#viewer[data-request="providers"]').waitFor()
  assert.equal(await page.locator('[data-settings-section="providers"]').count(), 0)
  assert.deepEqual(await viewer.evaluate((el: HTMLInputElement) =>
    [document.activeElement === el, el.selectionStart, el.selectionEnd]), [true, 2, 6])
  await show("profile", true)
  await page.locator("#viewer:disabled").waitFor()
  await show("general", false)
  await page.locator("#viewer:focus:enabled").waitFor()
  assert.equal(await original!.evaluate(el => el === document.querySelector("#viewer")), true)
  assert.equal(await viewer.inputValue(), "reader locale")
  assert.equal(await page.locator('[data-settings-section="profile"]').count(), 0)
  assert.deepEqual(errors, [])
})
