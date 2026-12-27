import { LANGUAGE_NAMES, localizedTexts, textKeys } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium, expect } from "@playwright/test"
import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

test("all Settings languages include the MCP evidence and permission notices", async () => {
  for (const locale of LANGUAGE_NAMES) {
    const module = { messages: localizedTexts(`${locale}Settings`) }
    const messages = Object.values(module)[0] as Record<string, string>
    for (const key of textKeys("settings.plugins.proof.")) assert.ok(messages[key]?.trim(), locale + " " + key)
  }
})

test("MCP startup, project plan and account checks stay independent through errors, disconnect and restart", async () => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: { "app/studio/settings/_components/CodevalancheVercelSettings": "exports.CodevalancheVercelSettings=()=>null" },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { TooltipProvider } from "@/components/ui/tooltip"
      import { CodevalancheDesktopSettingsPluginsSection as Plugins } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection"
      import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
      installCodevalancheLocalizationSource(async () => ({
        settings: { uiLocale: location.search === "?ro" ? "ro" : "en", timeFormat: "system" }, writable: false
      }))
      const root = createRoot(document.getElementById("root"))
      window.switchProject = (id, name) => root.render(<TooltipProvider><Plugins key={id}
        workspaceId={id} workspaceName={name} fetchImpl={fetch} /></TooltipProvider>)
      refreshCodevalancheLocalization().then(() => window.switchProject("ws-private", "Atlas"))
    `,
  })
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1120, height: 900 } })
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    const actions: string[] = []
    let disconnected = false
    let restarted = false
    let answer = "ok"
    let offline = false
    let extra = false
    const delayed = Promise.withResolvers<void>()
    const entry = {
      id: "local", name: "Archive", sourceLabel: "Lab", kind: "mcp", iconId: "generic", description: "",
      catalogId: null, pluginDir: null, harnessManaged: false,
      origin: "user", enabled: true, effectiveEnabled: true, workspaceOverride: null, builtinToolNames: [],
      harnesses: ["codex", "claude-code"], mcp: { type: "stdio", command: "lab", args: [], envNames: [] },
    }
    const hosted = { ...entry, id: "remote", name: "Calendar", origin: "catalog",
      mcp: { type: "http", url: "https://calendar.test", headerNames: [] } }
    await page.route("**/*", async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== "http://settings.test") return route.abort()
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
      if (request.method() === "POST") {
        const { action, connectorId } = request.postDataJSON()
        actions.push(action + "/" + connectorId)
        if (action === "disconnect") {
          disconnected = true
          return route.fulfill({ json: { ok: true, revoked: "yes" } })
        }
        if (answer === "pending") {
          await delayed.promise
          return route.fulfill({ json: { ok: true, toolCount: 1, tools: ["late"] } })
        }
        if (answer === "bad") return route.fulfill({ json: { ok: true, toolCount: 2, tools: ["one"] } })
        if (answer !== "ok") return route.fulfill({ status: 409, json: { ok: false, error: answer } })
        return route.fulfill({ json: { ok: true, toolCount: 2, tools: ["list_events", "find_event"] } })
      }
      if (!url.pathname.endsWith("/plugins")) return route.fulfill({ status: 404 })
      if (offline) return route.fulfill({ status: 503, json: { ok: false } })
      const restricted = url.searchParams.get("workspaceId") === "ws-other"
      const local = restricted ? { ...entry, projectPath: "D:/Lab/Atlas" } : restarted ? entry : { ...entry, startupProblem: "failed", launchProblems: { codex: "failed" },
        launchSignals: { codex: { issue: "failed" }, "claude-code": { issue: null, at: 1764561600000 } } }
      return route.fulfill({ json: {
        ok: true, platform: "win32", workspaceId: url.searchParams.get("workspaceId"), catalog: extra ? [{
          id: "github", kind: "mcp", installKind: "mcp-http", connect: { state: "token" }, matchedEntryIds: ["git"],
          sourceLabel: "Lab", sourceUrl: "https://github.test/", descriptionKey: "github", verifiedAt: "2026-12-01",
          installCommand: null, installUrl: null, sources: [], availability: "installed", name: "GitHub", iconId: "github",
        }] : [],
        registry: { claudeMcpAuthority: false, imports: { codex: null, claudeCode: null }, entries: extra ? [local, hosted, {
          ...hosted, id: "git", name: "GitHub", description: "Lab", catalogId: "github",
          mcp: { ...hosted.mcp, url: "https://github.test/mcp/", headerNames: ["Authorization"] },
        }] : disconnected ? [local] : [local, hosted] },
        launch: { codex: { enabledEntryIds: ["local", "remote"] }, claudeCode: { enabledEntryIds: ["local"] } },
        connectors: { storeAvailable: true, pendingConnectorIds: [], items: disconnected ? [] : [{
          entryId: "remote", connectorId: "lab", state: "connected", accountLabel: null, connectedAt: "2026-12-01T10:00:00Z",
        }] },
      } })
    })
    const byId = (id: string) => page.getByTestId(id)
    const open = async (name: string) => page.getByRole("button", { name, exact: true }).click()
    const mount = async (locale = "") => {
      await page.goto("http://settings.test/" + locale)
      await page.addStyleTag({ content: await motionRegressionCss() })
      await page.addScriptTag({ content: bundle })
      await byId("codevalanche-plugins-tab-mcps").click()
    }
    const capture = async (name: string) => {
      if (process.env.MCP_PROOF) await page.screenshot({ path: process.env.MCP_PROOF + "-" + name + ".png", animations: "disabled" })
    }
    await mount()
    await page.setViewportSize({ width: 320, height: 780 })
    await expect(byId("codevalanche-plugins-add")).toHaveAccessibleName("Add MCP server")
    const importButton = byId("codevalanche-plugins-import")
    await expect(importButton).toHaveAccessibleName("Import from Claude Code and Codex")
    assert.equal(await byId("codevalanche-plugins-settings").evaluate(node => node.scrollWidth <= node.clientWidth), true)
    await importButton.focus()
    await page.keyboard.press("Enter")
    const dialog = byId("codevalanche-plugins-import-confirm")
    await expect(dialog).toBeVisible()
    await page.keyboard.press("Tab")
    await expect(dialog.locator(":focus")).toHaveCount(1)
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await expect(importButton).toBeFocused()
    assert.deepEqual(actions, [])
    await page.setViewportSize({ width: 1120, height: 900 })
    const list = await byId("codevalanche-plugin-not-working-local").innerText()
    await open("Archive")
    const details = byId("codevalanche-plugin-details")
    const local = await details.innerText()
    await capture("local")
    await open("Close details")
    await open("Calendar")
    const before = await details.innerText()
    assert.deepEqual(actions, [])
    await byId("verify-connector").click()
    await expect(byId("connector-tools")).toBeVisible()
    const verified = await details.innerText()
    await capture("checked")
    answer = "tools_unavailable"
    await byId("verify-connector").click()
    await expect(details.getByRole("alert")).toBeVisible()
    await expect(byId("verified-tools")).toHaveCount(0)
    await capture("failure")
    answer = "ok"
    await byId("verify-connector").click()
    await expect(byId("connector-tools")).toBeVisible()
    await byId("codevalanche-plugin-details-disconnect").click()
    await byId("codevalanche-plugins-row-action-confirm-go").click()
    await expect(byId("codevalanche-plugin-row-remote")).toHaveCount(0)
    await expect(details).toHaveCount(0)
    await byId("codevalanche-plugins-import").click()
    const warning = await byId("codevalanche-plugins-import-confirm").innerText()
    await capture("import")
    restarted = true
    disconnected = false
    await mount()
    await open("Calendar")
    const restart = await details.innerText()
    await expect(byId("verified-tools")).toHaveCount(0)
    await capture("restart")
    const checks = {
      past: list.includes("Startup issue"), plan: local.includes("Atlas") && local.includes("Launch plan"),
      usage: local.includes("Use by project and provider is unconfirmed"),
      unchecked: before.includes("Availability") && before.includes("Unconfirmed"),
      checked: verified.includes("Tool list received"), permissions: warning.includes("new permissions"),
      restart: restart.includes("Unconfirmed") && !restart.includes("Ready"),
    }
    console.log(JSON.stringify({ checks, actions, errors }))
    assert.deepEqual(errors, [])
    assert.deepEqual(actions, ["verify/lab", "verify/lab", "verify/lab", "disconnect/lab"])
    assert.ok(Object.values(checks).every(Boolean))
    assert.doesNotMatch(local, /ws-private|Available in/)
    await expect(byId("plugin-launch-plan")).toContainText("Codex")
    await expect(byId("plugin-launch-plan")).not.toContainText("Claude Code")
    answer = "bad"
    await byId("verify-connector").click()
    await expect(details.getByRole("alert")).toBeVisible()
    await expect(byId("verified-tools")).toHaveCount(0)
    answer = "needs_sign_in"
    await byId("verify-connector").click()
    await expect(byId("codevalanche-plugin-details-connect")).toBeVisible()
    await expect(byId("connector-tools")).toHaveCount(0)
    await capture("sign-in")
    await details.getByRole("button", { name: "Refresh" }).click()
    await expect(byId("verify-connector")).toBeVisible()
    answer = "ok"
    await byId("verify-connector").click()
    await expect(byId("connector-tools")).toBeVisible()
    offline = true
    await details.getByRole("button", { name: "Refresh" }).click()
    await expect(details.getByRole("alert")).toBeVisible()
    await expect(byId("connector-tools")).toHaveCount(0)
    offline = false
    await details.getByRole("button", { name: "Refresh" }).click()
    await expect(byId("verify-connector")).toBeVisible()
    answer = "pending"
    const pending = page.waitForRequest(request => request.method() === "POST")
    await byId("verify-connector").click()
    await pending
    await open("Close details")
    await open("Calendar")
    const settled = page.waitForResponse(response => response.request().method() === "POST")
    delayed.resolve()
    await settled
    await expect(byId("verify-connector")).toBeVisible()
    await expect(byId("verified-tools")).toHaveCount(0)
    answer = "ok"
    await byId("verify-connector").click()
    await expect(byId("verified-tools")).toBeVisible()
    await page.evaluate('window.switchProject("ws-other", "Oasis")')
    await expect(details).toHaveCount(0)
    await byId("codevalanche-plugins-tab-mcps").click()
    await open("Calendar")
    await expect(byId("verified-tools")).toHaveCount(0)
    await expect(byId("plugin-launch-plan")).toContainText("Oasis")
    await open("Close details")
    await open("Archive")
    await expect(byId("plugin-launch-plan")).not.toContainText("Codex")
    await expect(byId("codevalanche-plugin-details-project")).toContainText("D:/Lab/Atlas")
    await capture("restricted")
    extra = true
    restarted = false
    await mount("?ro")
    await open("Archive")
    await expect(details).toContainText("Disponibilitate")
    await expect(details).toContainText("Plan de pornire")
    await capture("local-ro")
    await open("Închide detaliile")
    await expect(details).toHaveCount(0)
    await open("GitHub")
    await expect(details).toContainText("get_me")
    await expect(byId("github-check")).toBeVisible()
    await capture("github-ro")
    assert.deepEqual(actions.slice(4), Array(5).fill("verify/lab"))
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})
