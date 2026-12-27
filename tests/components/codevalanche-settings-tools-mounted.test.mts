import test from "node:test"
import assert from "node:assert/strict"
import { chromium, expect } from "@playwright/test"
import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("Settings separates MCP launch errors from plugin preferences, recovers shell detection and preserves explicit Git choices", async () => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "app/studio/settings/_components/CodevalancheVercelSettings": "exports.CodevalancheVercelSettings=()=>null",
    },
    entry: [
      'import { TooltipProvider } from "@/components/ui/tooltip"',
      'import React from "react"',
      'import { createRoot } from "react-dom/client"',
      'import { CodevalancheDesktopSettingsPluginsSection as Plugins } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection"',
      'import { CodevalancheDesktopSettingsSourceControlSection as Git } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsTerminalSection"',
      'import { createDefaultCodevalancheDesktopGitSettings } from "@/lib/desktop/settings/terminalAndSourceControlSettings"',
      'function Screen() { const [git, save] = React.useState(createDefaultCodevalancheDesktopGitSettings); return <><Git settings={{}} gitSettings={git} canSave isSaving={false} onGitChange={v=>{window.saved=v;save(v)}} showTerminal terminalSettings={{integratedShell:"auto"}} /><Plugins fetchImpl={fetch} /></> }',
      'createRoot(document.getElementById("root")).render(<TooltipProvider><Screen /></TooltipProvider>)',
    ].join("\n"),
  })
  const browser = await chromium.launch({headless:true})
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(4500)
    const errors:string[] = []
    page.on("pageerror", error => errors.push(error.message))
    const record = (id: string, kind: string) => ({
      id, kind, name:id, sourceLabel:"Lab", description:"", iconId:"generic", builtinToolNames:[], origin:"user",
      harnesses:["codex"], enabled:true, effectiveEnabled:true, workspaceOverride:null,
      harnessManaged:false, catalogId:null, pluginDir:null,
      mcp: kind === "mcp" ? {type:"stdio",command:"demo",args:[],envNames:[]} : null,
    })
    const plugin = record("Review","plugin")
    const server = {...record("Local","mcp"), startupProblem:"failed",launchProblems:{codex:"failed"},launchSignals:{codex:{issue:"failed"},"claude-code":{at:1900000000000,issue:null}}}
    const entries = [plugin,server]
    let shells = 0
    const actions:string[] = []
    await page.route("http://settings.test/**", async route => {
      const req = route.request()
      const path = new URL(req.url()).pathname
      if (path === "/") return route.fulfill({ contentType:"text/html", body:'<div id="root"></div>' })
      if (path.endsWith("/terminal-shells")) {
        if (++shells === 1) return route.fulfill({status:503,json:{ok:false}})
        return route.fulfill({json:{ok:true,shells:[{shell:"cmd",label:"Command Prompt",executablePath:"cmd.exe"}]}})
      }
      if (!path.endsWith("/plugins")) return route.fulfill({status:404})
      const change = req.method() === "POST" ? req.postDataJSON() : null
      if (change) {
        actions.push(change.action)
        if (change.action === "add_mcp") entries.push(record(change.name,"mcp"))
        if (change.action === "set_enabled" && change.entryId === "Review") plugin.enabled = plugin.effectiveEnabled = change.enabled
      }
      return route.fulfill({json:{ok:true,workspaceId:null,platform:"win32",entryId:change?.name,registry:{entries,imports:{claudeCode:null,codex:null},claudeMcpAuthority:false},catalog:[]}})
    })
    await page.goto("http://settings.test/")
    await page.addScriptTag({content:bundle})
    const byId = (id:string) => page.getByTestId(id)
    await expect(byId("git-setting-createDraftPullRequests")).toHaveAttribute("aria-checked","true")
    await byId("git-setting-createDraftPullRequests").click()
    await expect(byId("git-setting-createDraftPullRequests")).toHaveAttribute("aria-checked","false")
    await expect(byId("git-setting-autoMergeWhenReady")).toHaveCount(0)
    await byId("git-setting-watchAndFixPullRequests").click()
    await expect(byId("git-setting-autoMergeWhenReady")).toHaveAttribute("aria-checked","false")
    const prefix = byId("git-setting-branchPrefix")
    await prefix.fill("team/")
    await prefix.press("Enter")
    await prefix.fill("wrong..name")
    await prefix.blur()
    await expect(prefix).toHaveAttribute("aria-invalid","true")
    assert.equal(await page.evaluate("window.saved.branchPrefix"),"team/")
    const terminal = byId("terminal-settings-group")
    await expect(byId("terminal-integrated-shell")).toHaveCount(0)
    await terminal.getByRole("button").click()
    await expect(byId("terminal-integrated-shell")).toContainText("Command Prompt")
    await expect(byId("codevalanche-plugins-summary")).toHaveText("1 of 1 enabled")
    await expect(byId("codevalanche-plugin-row-Local")).toHaveCount(0)
    await byId("codevalanche-plugin-toggle-Review").click()
    await expect(byId("codevalanche-plugins-summary")).toHaveText("0 of 1 enabled")
    await byId("codevalanche-plugins-tab-mcps").click()
    await expect(byId("codevalanche-plugin-row-Review")).toHaveCount(0)
    await expect(byId("codevalanche-plugin-not-working-Local")).toContainText("Codex")
    await byId("codevalanche-plugin-row-Local").getByRole("button",{name:"Local",exact:true}).click()
    await expect(byId("plugin-last-start")).toContainText("Ready")
    await expect(byId("plugin-last-start")).toContainText("Codex")
    await page.getByRole("button",{name:"Close details",exact:true}).click()
    await expect(byId("plugin-last-start")).toHaveCount(0)
    await byId("codevalanche-directory-toggle").click()
    await expect(byId("codevalanche-plugins-directory")).toBeVisible()
    await byId("codevalanche-plugins-tab-plugins").click()
    await byId("codevalanche-plugins-search").fill("unrelated")
    await byId("codevalanche-plugins-add").click()
    await byId("codevalanche-plugins-add-name").fill("Another")
    await byId("codevalanche-plugins-add-command").fill("example")
    await byId("codevalanche-plugins-add-submit").click()
    await expect(byId("codevalanche-plugin-row-Another")).toBeAttached()
    assert.deepEqual(errors,[])
    assert.deepEqual(actions,["set_enabled","add_mcp"])
  } finally { await browser.close() }
})

test("A server the system keyring refused is not shown as saved, and the dialog says why", async () => {
  const bundle = await buildCodevalancheChromiumBundle({
    entry: [
      'import { TooltipProvider } from "@/components/ui/tooltip"',
      'import React from "react"',
      'import { createRoot } from "react-dom/client"',
      'import { CodevalancheDesktopSettingsPluginsSection as Plugins } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection"',
      'createRoot(document.getElementById("root")).render(<TooltipProvider><Plugins fetchImpl={fetch} /></TooltipProvider>)',
    ].join("\n"),
  })
  const browser = await chromium.launch({headless:true})
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(4500)
    const errors:string[] = []
    page.on("pageerror", error => errors.push(error.message))
    const entries:unknown[] = []
    const refusals = ["secret_custody_service_timeout","secret_custody_service_unavailable"]
    await page.route("http://settings.test/**", async route => {
      const req = route.request()
      const path = new URL(req.url()).pathname
      if (path === "/") return route.fulfill({ contentType:"text/html", body:'<div id="root"></div>' })
      if (!path.endsWith("/plugins")) return route.fulfill({status:404})
      if (req.method() === "POST") return route.fulfill({status:500,json:{ok:false,error:refusals.shift()}})
      return route.fulfill({json:{ok:true,workspaceId:null,platform:"win32",registry:{entries,imports:{claudeCode:null,codex:null},claudeMcpAuthority:false},catalog:[]}})
    })
    await page.goto("http://settings.test/")
    await page.addScriptTag({content:bundle})
    const byId = (id:string) => page.getByTestId(id)
    await byId("codevalanche-plugins-tab-mcps").click()
    await byId("codevalanche-plugins-add").click()
    await byId("codevalanche-plugins-add-name").fill("Private")
    await byId("codevalanche-plugins-add-command").fill("example")
    for (const sentence of ["Your system keyring did not answer, so the server was not saved.", "No system keyring is available, so the server was not saved."]) {
      await byId("codevalanche-plugins-add-submit").click()
      await expect(byId("codevalanche-plugins-add-error")).toContainText(sentence)
      await expect(byId("codevalanche-plugins-add-submit")).toBeVisible()
      await expect(byId("codevalanche-plugin-row-Private")).toHaveCount(0)
    }
    assert.deepEqual(errors,[])
  } finally { await browser.close() }
})

test("While a locked keyring waits for its password the dialog says so, and a dismissed or late unlock saves nothing", async () => {
  const bundle = await buildCodevalancheChromiumBundle({
    entry: [
      'import { TooltipProvider } from "@/components/ui/tooltip"',
      'import React from "react"',
      'import { createRoot } from "react-dom/client"',
      'import { CodevalancheDesktopSettingsPluginsSection as Plugins } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection"',
      'createRoot(document.getElementById("root")).render(<TooltipProvider><Plugins fetchImpl={fetch} /></TooltipProvider>)',
    ].join("\n"),
  })
  const browser = await chromium.launch({headless:true})
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(4500)
    const errors:string[] = []
    page.on("pageerror", error => errors.push(error.message))
    let answerSave: (code: string) => void = () => {}
    await page.route("http://settings.test/**", async route => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.pathname === "/") return route.fulfill({ contentType:"text/html", body:'<div id="root"></div>' })
      if (!url.pathname.endsWith("/plugins")) return route.fulfill({status:404})
      if (url.searchParams.get("keyring") === "unlock-wait") return route.fulfill({json:{ok:true,waitingForUnlock:true}})
      if (req.method() === "POST") {
        const code = await new Promise<string>(resolve => { answerSave = resolve })
        return route.fulfill({status:500,json:{ok:false,error:code}})
      }
      return route.fulfill({json:{ok:true,workspaceId:null,platform:"win32",registry:{entries:[],imports:{claudeCode:null,codex:null},claudeMcpAuthority:false},catalog:[]}})
    })
    await page.goto("http://settings.test/")
    await page.addScriptTag({content:bundle})
    const byId = (id:string) => page.getByTestId(id)
    await byId("codevalanche-plugins-tab-mcps").click()
    await byId("codevalanche-plugins-add").click()
    await byId("codevalanche-plugins-add-name").fill("Private")
    await byId("codevalanche-plugins-add-command").fill("example")
    for (const [code, sentence] of [
      ["secret_custody_unlock_dismissed", "The system keyring stayed locked, so the server was not saved."],
      ["secret_custody_unlock_timeout", "The system keyring was not unlocked in time, so the server was not saved."],
    ]) {
      await byId("codevalanche-plugins-add-submit").click()
      await expect(byId("codevalanche-plugins-add-notice")).toContainText("Waiting for the system keyring to be unlocked")
      answerSave(code)
      await expect(byId("codevalanche-plugins-add-error")).toContainText(sentence)
      await expect(byId("codevalanche-plugins-add-notice")).toHaveCount(0)
      await expect(byId("codevalanche-plugin-row-Private")).toHaveCount(0)
    }
    assert.deepEqual(errors,[])
  } finally { await browser.close() }
})
