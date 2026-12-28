import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as copy } from "../helpers/localizedTexts.mts"

// The real Automations dialog, form and model client. Only the network is replaced.
// A failed models read answers like the native route (codevalanche-ai-connections/src/models/mod.rs `internal`): 500 { ok: false }.
test("the automation form says that no AI is connected only when the model list answered so", async (t) => {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioAutomationsDialog } from "./app/studio/_components/CodevalancheStudioAutomationsDialog"
      createRoot(document.querySelector("main")).render(<CodevalancheStudioAutomationsDialog
        workspaces={[{ id: "w1", name: "Fixture", rootDir: "C:/fixture" }]} selectedWorkspaceId="w1" open onOpenChange={() => {}} />)
    ` },
    bundle: true, loader: { ".css": "empty", ".module.css": "empty" }, charset: "utf8", write: false, platform: "browser", jsx: "automatic", format: "iife",
    define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ locale: "en-US" })
  page.setDefaultTimeout(6000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const pending: ((answer: { status: number; json: unknown }) => void)[] = []
  let asked: (() => void) | null = null
  const nextRead = () => new Promise<void>((resolve) => { asked = resolve })
  await page.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/studio") return route.fulfill({ contentType: "text/html", body: "<main></main>" })
    if (path === "/api/codevalanche-desktop/models") {
      const answer = new Promise<{ status: number; json: unknown }>((resolve) => pending.push(resolve))
      asked?.()
      return route.fulfill(await answer)
    }
    if (path.endsWith("/automations")) return route.fulfill({ json: { ok: true, items: [], health: null } })
    return route.fulfill({ status: 404, json: { ok: false } })
  })
  await page.goto("http://fixture.invalid/studio")
  const first = nextRead()
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  await first
  await page.getByRole("button", { name: copy["studio.remaining.newAutomation"] }).first().click()
  const noModel = page.getByTestId("codevalanche-automation-form-no-model")
  const reading = page.getByTestId("codevalanche-automation-form-models-read")
  await noModel.or(reading).waitFor().catch((error) => { throw new Error(errors.join("; ") || String(error)) })
  assert.equal(await noModel.count(), 0, "a list that has not answered is not an empty list")
  assert.match(await reading.innerText(), new RegExp(copy["studio.composer.modelPicker.loadingTitle"], "u"))

  pending[0]!({ status: 500, json: { ok: false, error: "models_unavailable" } })
  await reading.filter({ hasText: copy["studio.composer.modelPicker.loadFailedBody"] }).waitFor()
  assert.equal(await noModel.count(), 0, "a failed read is not an empty list")

  const second = nextRead()
  await reading.getByText(copy["studio.core.retry"], { exact: true }).click()
  await second
  await reading.filter({ hasText: copy["studio.composer.modelPicker.loadingTitle"] }).waitFor()
  pending[1]!({ status: 200, json: { ok: true, source: "live", models: [] } })
  await noModel.waitFor()
  assert.match(await noModel.innerText(), new RegExp(copy["studio.automations.noModel"].slice(0, 20), "u"))
  assert.equal(await reading.count(), 0)
  assert.deepEqual(errors, [])
})
