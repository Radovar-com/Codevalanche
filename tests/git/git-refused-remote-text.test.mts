import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"

// The real hook: the engine's answer to a fetch goes in, the shown sentence comes out.
const entry = `
  import { createRoot } from "react-dom/client"
  import { useCodevalancheStudioActivityGit } from "@/app/studio/_components/useCodevalancheStudioActivityGit"
  window.fetch = async (url, init) => init?.method === "POST"
    ? Response.json({ ok: false, result: { ok: false, code: window.code, message: "The engine's own words." } }, { status: 409 })
    : Response.json({ ok: true, state: { initialized: true, branches: [], remotes: [] } })
  function Git() {
    const git = useCodevalancheStudioActivityGit({ workspaceId: "demo", readPullRequest: false })
    window.fetchRemote = () => git.mutate({ action: "fetch" })
    return <output>{git.client.errorMessage}</output>
  }
  createRoot(document.getElementById("root")).render(<Git/>)
`

test("a refused remote says why in the person's language, not in the engine's words", async t => {
  const bundle = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, charset: "utf8", define: { "process.env": "{}" }, jsx: "automatic", write: false,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  await page.route("**/*", route => route.request().url() === "http://127.0.0.1/test"
    ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort())
  await page.goto("http://127.0.0.1/test")
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  await page.waitForFunction(() => (window as any).fetchRemote)

  for (const [code, shown] of [
    ["git_ssh_command_refused", "This project sets its own SSH command, which Codevalanche does not run. Use your Git client for this remote."],
    ["git_remote_refused", "The request was refused."],
    ["another_code", "The engine's own words."],
  ] as const) {
    await page.evaluate(async code => { (window as any).code = code; await (window as any).fetchRemote() }, code)
    await page.waitForFunction(text => document.querySelector("output")!.textContent === text, shown).catch(() => {})
    assert.equal(await page.locator("output").textContent(), shown, code)
  }
})
