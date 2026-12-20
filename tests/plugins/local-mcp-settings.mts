// Driven by services_local_mcp_browser_to_native. Only the WebView IPC boundary is replaced by pipes.
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { createInterface } from "node:readline"
import { chromium, expect } from "@playwright/test"
import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

const calls: string[] = []
let refuse = false
let stall = false
const server = createServer(async (req, res) => {
  let data = ""
  for await (const chunk of req) data += chunk
  const { id, method } = JSON.parse(data)
  calls.push(method)
  assert.equal(req.url, "/mcp")
  assert.equal(req.headers.authorization, undefined)
  if (stall) return
  if (refuse) { res.writeHead(403).end("UPSTREAM_SECRET"); return }
  const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
    : { tools: [{ name: "read_notes", description: "PRIVATE_DESCRIPTION" }, { name: "read_notes" }] }
  res.setHeader("Content-Type", "application/json")
  res.end(id ? JSON.stringify({ jsonrpc: "2.0", id, result }) : "")
})
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
const address = server.address()
assert(address && typeof address !== "string")
process.stdout.write(address.port + "\n")
const replies = createInterface({ input: process.stdin })
const iterator = replies[Symbol.asyncIterator]()
const browser = await chromium.launch({ headless: true })
const timeout = setTimeout(() => process.exit(1), 90000)
try {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: { "app/studio/settings/_components/CodevalancheVercelSettings": "exports.CodevalancheVercelSettings=()=>null" },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { TooltipProvider } from "@/components/ui/tooltip"
      import { CodevalancheDesktopSettingsPluginsSection as Plugins } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection"
      import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
      installCodevalancheLocalizationSource(async () => ({ settings: { uiLocale: "ro", timeFormat: "24h" }, writable: false }))
      refreshCodevalancheLocalization().then(() => createRoot(document.getElementById("root")).render(
        <TooltipProvider><Plugins workspaceId="Atlas" workspaceName="Atlas" fetchImpl={fetch} /></TooltipProvider>))
    `,
  })
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  page.setDefaultTimeout(7500)
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.message))
  await page.route("**/*", async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== "http://settings.test") return route.abort()
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
    if (!url.pathname.endsWith("/plugins")) return route.abort()
    process.stdout.write((req.postData() ?? "null") + "\n")
    const line = await iterator.next()
    assert(!line.done)
    assert.doesNotMatch(line.value, /PRIVATE_DESCRIPTION|UPSTREAM_SECRET/)
    return route.fulfill(JSON.parse(line.value))
  })
  const by = (id: string) => page.getByTestId(id)
  const mount = async () => {
    await page.goto("http://settings.test/")
    await page.addStyleTag({ content: await motionRegressionCss() })
    await page.addScriptTag({ content: bundle })
    await by("codevalanche-plugins-tab-mcps").click()
    await expect(by("codevalanche-plugins-summary")).toBeVisible()
  }
  const shot = async (label: string) => {
    await page.mouse.move(2, 2)
    await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations === 1).map(a => a.finished.catch(() => undefined))))
    if (process.env.MCP_PROOF) await page.screenshot({path: process.env.MCP_PROOF + "-" + label + ".png", animations: "disabled"})
  }
  const close = () => page.getByRole("button", { name: "Închide detaliile", exact: true }).click()
  const row = (id: string) => by("codevalanche-plugin-row-mcp:" + id + ":lab")
  const open = (id: string) => row(id).getByRole("button", { name: "lab", exact: true }).click()
  const check = by("verify-local-mcp")
  await mount()
  await by("codevalanche-plugins-import").click()
  await by("codevalanche-plugins-import-confirm-go").click()
  await expect(row("codex")).toBeVisible()
  await expect(by("codevalanche-plugins-installed").locator("li")).toHaveCount(2)
  await shot("import")
  for (const [source,label] of [["claude-code","Claude Code"],["codex","Codex"]]) {
    const start = calls.length
    await open(source)
    await shot(source + "-before")
    await expect(check).toBeVisible()
    await expect(by("plugin-launch-plan")).toContainText(label)
    await expect(by("plugin-launch-plan")).not.toContainText(source === "codex" ? "Claude Code" : "Codex")
    await expect(row(source)).toContainText(label)
    assert.equal(calls.length, start)
    await check.click()
    await expect(by("verified-tools").locator("code")).toHaveCount(1)
    await expect(by("verified-tools")).toContainText("read_notes")
    assert.deepEqual(calls.slice(start), ["initialize", "notifications/initialized", "tools/list"])
    await shot(source + "-receipt")
    refuse = true
    await check.click()
    await expect(by("codevalanche-plugin-details").getByRole("alert")).toBeVisible()
    await expect(by("verified-tools")).toHaveCount(0)
    await shot(source + "-refused")
    refuse = false
    if (source === "codex") {
      assert.equal(calls.length, 8)
      stall = true
      const started = Date.now()
      await check.click()
      await expect(by("cancel-local-mcp")).toBeVisible()
      await expect(by("codevalanche-plugin-details").getByRole("alert")).toBeVisible({ timeout: 9500 })
      const elapsed = Date.now() - started
      assert(elapsed >= 5000 && elapsed < 7500, "native timeout " + elapsed)
      await expect(by("verified-tools")).toHaveCount(0)
      await shot("timeout")
      process.stderr.write(JSON.stringify({ timeoutMs: elapsed }) + "\n")
      stall = false
    }
    await by("codevalanche-plugin-details-workspace-toggle").click()
    await expect(by("codevalanche-plugin-details-workspace-toggle")).toHaveAttribute("aria-checked","false")
    await expect(check).toHaveCount(0)
    await close()
  }
  await mount()
  for (const id of ["codex","claude-code"]) {
    await open(id)
    await expect(check).toHaveCount(0)
    await expect(by("codevalanche-plugin-details-workspace-toggle")).toHaveAttribute("aria-checked","false")
    await close()
  }
  await shot("reopened")
  await by("codevalanche-plugins-undo-import").click()
  await by("codevalanche-plugins-undo-import-confirm-go").click()
  await expect(by("codevalanche-plugins-installed").locator("li")).toHaveCount(0)
  await expect(by("codevalanche-plugins-undo-import")).toHaveCount(0)
  await shot("undo")
  assert.deepEqual(calls.slice(-2), ["initialize", "initialize"])
  assert.equal(calls.length, 9)
  assert.deepEqual(errors, [])
  process.stderr.write(JSON.stringify({ calls, errors }) + "\n")
} finally {
  clearTimeout(timeout)
  await browser.close()
  server.close()
  replies.close()
  process.stdin.destroy()
}
