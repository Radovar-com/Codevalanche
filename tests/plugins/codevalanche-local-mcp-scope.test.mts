import assert from "node:assert/strict"
import test from "node:test"
import { chromium, expect } from "@playwright/test"
import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

test("local MCP receipts and pending checks belong to exactly one project, server and launch plan", async () => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: { "app/studio/settings/_components/CodevalancheVercelSettings": "exports.CodevalancheVercelSettings=()=>null" },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { TooltipProvider } from "@/components/ui/tooltip"
      import { CodevalancheDesktopSettingsPluginsSection as Plugins } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection"
      import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
      installCodevalancheLocalizationSource(async () => ({ settings: { uiLocale: "en", timeFormat: "24h" }, writable: false }))
      const root = createRoot(document.getElementById("root"))
      window.requests = []
      const request = (url, init) => {
        if (init?.method !== "POST") return fetch(url, init)
        return new Promise(resolve => window.requests.push({ ...JSON.parse(init.body), signal: init.signal, resolve }))
      }
      window.reply = (i, overrides) => {
        const { entryId, workspaceId, localScope, resolve } = window.requests[i]
        resolve(Response.json({ ok: true, entryId, workspaceId, localScope, toolCount: 1, tools: ["current"], ...overrides }))
      }
      window.project = id => root.render(<TooltipProvider><Plugins workspaceId={id} workspaceName={id} fetchImpl={request}/></TooltipProvider>)
      refreshCodevalancheLocalization().then(() => window.project("Atlas"))
    `,
  })
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", e => errors.push(e.message))
    const entryId = "mcp:codex:lab"
    let scope = "a".repeat(64)
    let endpoint = "http://127.0.0.1:31099/mcp"
    let provider = "codex"
    await page.route("**/*", route => {
      const url = new URL(route.request().url())
      if (url.origin !== "http://settings.test") return route.abort()
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
      if (!url.pathname.endsWith("/plugins")) return route.abort()
      const entry = {
        id: entryId, name: "lab", sourceLabel: "Codex", kind: "mcp", iconId: "generic", description: "",
        origin: "codex", enabled: true, effectiveEnabled: true, workspaceOverride: null, builtinToolNames: [],
        harnessManaged: false, catalogId: null, pluginDir: null,
        harnesses: ["codex", "claude-code"], mcp: { type: "http", url: new URL(endpoint).origin, headerNames: [] },
        localCheck: endpoint, localScope: scope,
        ...(url.searchParams.get("workspaceId") === "Elsewhere" ? { projectPath: "D:/Atlas", projectInScope: false } : {}),
      }
      return route.fulfill({ json: {
        ok: true, workspaceId: url.searchParams.get("workspaceId"), platform: "win32", catalog: [],
        connectors: { storeAvailable: true, pendingConnectorIds: [], items: [] },
        registry: { claudeMcpAuthority: false, imports: { claudeCode: null, codex: null }, entries: [entry] },
        launch: { codex: { enabledEntryIds: provider === "codex" ? [entryId] : [] },
          claudeCode: { enabledEntryIds: provider === "claude-code" ? [entryId] : [] } },
      } })
    })
    await page.goto("http://settings.test/")
    await page.addStyleTag({ content: await motionRegressionCss() })
    await page.addScriptTag({ content: bundle })
    const by = (id: string) => page.getByTestId(id)
    const open = () => page.getByRole("button", { name: "lab", exact: true }).click()
    const check = () => by("verify-local-mcp").click()
    const tools = by("verified-tools")
    const cancel = by("cancel-local-mcp")
    const reply = (i: number, overrides = {}) => page.evaluate(([i, patch]) => (window as any).reply(i, patch), [i, overrides])
    const aborted = (i: number) => page.evaluate(i => (window as any).requests[i].signal?.aborted, i)
    await by("codevalanche-plugins-tab-mcps").click()
    await open()
    await check()
    await reply(0, { localScope: "x".repeat(64), tools: ["stale"] })
    await expect(tools).toHaveCount(0, { timeout: 1200 })
    await expect(by("codevalanche-plugin-details").getByRole("alert")).toBeVisible({ timeout: 1500 })
    await check()
    await reply(1)
    await expect(tools).toContainText("current")
    await check()
    await cancel.click()
    assert.equal(await aborted(2), true)
    await check()
    await reply(3)
    await expect(tools).toContainText("current")
    await reply(2, { tools: ["cancelled"] })
    await expect(tools).toHaveText("current")
    scope = "b".repeat(64)
    provider = "claude-code"
    endpoint = "http://127.0.0.1:31100/mcp"
    await by("codevalanche-plugin-details").getByRole("button", { name: "Refresh" }).click()
    await expect(by("plugin-launch-plan")).toContainText("Claude Code")
    await expect(tools).toHaveCount(0)
    await check()
    assert.deepEqual(await page.evaluate(() => {
      const { endpoint, localScope } = (window as any).requests[4]
      return { endpoint, localScope }
    }), { endpoint, localScope: scope })
    await page.evaluate(() => (window as any).project("Beta"))
    await expect(by("codevalanche-plugin-details")).toHaveCount(0)
    await open()
    await expect(by("plugin-launch-plan")).toContainText("Beta")
    assert.equal(await aborted(4), true)
    await reply(4, { tools: ["old_project"] })
    await expect(tools).toHaveCount(0)
    await check()
    await expect(by("codevalanche-plugin-details").getByRole("alert")).toBeVisible({ timeout: 9500 })
    assert.equal(await aborted(5), true)
    await reply(5, { tools: ["timed_out"] })
    await expect(tools).toHaveCount(0)
    await check()
    await page.getByRole("button", { name: "Close details", exact: true }).click()
    await expect(by("codevalanche-plugin-details")).toHaveCount(0)
    assert.equal(await aborted(6), true)
    await page.evaluate(() => (window as any).project("Elsewhere"))
    await expect(by("codevalanche-plugins-summary")).toContainText("0 of 1")
    await expect(by("codevalanche-plugin-row-" + entryId).getByRole("switch")).toHaveCount(0)
    await open()
    await expect(by("verify-local-mcp")).toHaveCount(0)
    await expect(by("codevalanche-plugin-details-workspace-toggle")).toHaveCount(0)
    await expect(by("plugin-launch-plan")).not.toContainText("Claude Code")
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})
