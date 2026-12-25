import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { build } from "esbuild"
import { chromium, type Route } from "@playwright/test"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN as copy } from "../helpers/localizedTexts.mts"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"

// The real setup guide in Chromium; only the network is replaced.
async function mount(t: TestContext, imports: string, element: string, answer: (route: Route, path: string) => unknown, url = "/studio") {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
      import { createRoot } from "react-dom/client"
      ${imports}
      createRoot(document.querySelector("main")).render(${element})
    ` },
    bundle: true, charset: "utf8", write: false, platform: "browser", jsx: "automatic", format: "iife",
    define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "router", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "router", namespace: "router" }))
      b.onLoad({ filter: /.*/, namespace: "router" }, () => ({ contents: "export const useRouter=()=>({push(){},refresh(){}});export const useSearchParams=()=>new URLSearchParams();export const usePathname=()=>'/studio'" }))
    } }],
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ locale: "en-US" })
  page.setDefaultTimeout(8000)
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/studio") return route.fulfill({ contentType: "text/html", body: "<main></main>" })
    return answer(route, path) ?? route.fulfill({ status: 404, json: { ok: false } })
  })
  await page.goto("http://fixture.invalid" + url)
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  return page
}

test("the setup guide does not say that no task has run when a project's conversations could not be read", async (t) => {
  // workspaces/:id/conversations refused, as the native routes answer an internal failure: 500 { ok: false, error }.
  let refused = true
  const page = await mount(t,
    `import { CodevalancheDesktopSetupGuideSection } from "./app/studio/settings/_components/CodevalancheDesktopSetupGuideSection"`,
    "<CodevalancheDesktopSetupGuideSection />",
    (route, path) => {
      if (path === "/api/codevalanche/workspaces") return route.fulfill({ json: { ok: true, workspaces: [{ id: "w1", name: "One", rootDir: "C:/one" }, { id: "w2", name: "Two", rootDir: "C:/two" }] } })
      if (path.endsWith("/w1/conversations")) return refused
        ? route.fulfill({ status: 500, json: { ok: false, error: "storage_unavailable" } })
        : route.fulfill({ json: { ok: true, conversations: [{ id: "c1", lastRunId: null }] } })
      if (path.endsWith("/w2/conversations")) return route.fulfill({ json: { ok: true, conversations: [] } })
      if (path.endsWith("/ai-review-decisions")) return route.fulfill({ json: { ok: true, decisions: [] } })
      if (path === "/api/codevalanche-desktop/settings") return route.fulfill({ json: { ok: true, settings: createDefaultCodevalancheDesktopSettings(), source: "file", loadState: "file", writable: true, revision: "r1", error: null } })
      return null
    }, "/studio?workspaceId=w1")
  const guide = page.getByTestId("codevalanche-desktop-setup-guide")
  const notRun = guide.getByText(copy["settings.setup.check.firstTask.notRun"])
  const unread = guide.getByText(copy["settings.setup.check.firstTask.readFailed"])
  await notRun.or(unread).first().waitFor()
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="codevalanche-setup-guide-recheck"]')?.disabled)
  assert.equal(await notRun.count(), 0, "an unreadable list is not proof that nothing ran")
  assert.equal(await unread.count(), 1)

  refused = false
  await page.getByTestId("codevalanche-setup-guide-recheck").click()
  await notRun.waitFor()
  assert.equal(await unread.count(), 0, "lists that answered without a run are the honest \"not yet\"")
})

test("the setup guide does not say there is no project when the projects could not be read", async (t) => {
  let refused = true
  const page = await mount(t,
    `import { CodevalancheDesktopSetupGuideSection } from "./app/studio/settings/_components/CodevalancheDesktopSetupGuideSection"`,
    "<CodevalancheDesktopSetupGuideSection />",
    (route, path) => {
      if (path === "/api/codevalanche/workspaces") return refused
        ? route.fulfill({ status: 500, json: { ok: false, error: "storage_unavailable" } })
        : route.fulfill({ json: { ok: true, workspaces: [{ id: "w1", name: "One", rootDir: "C:/one" }] } })
      if (path.endsWith("/conversations")) return route.fulfill({ json: { ok: true, conversations: [] } })
      if (path.endsWith("/ai-review-decisions")) return route.fulfill({ json: { ok: true, decisions: [] } })
      if (path === "/api/codevalanche-desktop/settings") return route.fulfill({ json: { ok: true, settings: createDefaultCodevalancheDesktopSettings(), source: "file", loadState: "file", writable: true, revision: "r1", error: null } })
      return null
    }, "/studio?workspaceId=w1")
  const guide = page.getByTestId("codevalanche-desktop-setup-guide")
  const none = guide.getByText(copy["settings.setup.check.project.noneYet"])
  const unread = guide.getByText(copy["settings.setup.check.project.readFailed"])
  await none.or(unread).first().waitFor()
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="codevalanche-setup-guide-recheck"]')?.disabled)
  assert.equal(await none.count(), 0, "an unread list is not an empty one")
  assert.equal(await unread.count(), 1)

  refused = false
  await page.getByTestId("codevalanche-setup-guide-recheck").click()
  await guide.getByText("C:/one").or(guide.getByText(copy["settings.setup.check.project.open"].replace("{project}", "One"))).first().waitFor()
  assert.equal(await unread.count(), 0)
})
