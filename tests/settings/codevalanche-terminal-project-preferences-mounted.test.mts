import assert from "node:assert/strict"
import { before, after, test, type TestContext } from "node:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import tailwind from "@tailwindcss/postcss"
import { build } from "esbuild"
import postcss from "postcss"
import { chromium, expect, type Browser } from "@playwright/test"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"

let browser: Browser
let script: string
before(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(), loader: "tsx",
      contents: `
        import {createRoot} from "react-dom/client"
        import {useState,useEffect} from "react"
        import {TooltipProvider} from "@/components/ui/tooltip"
        import {CodevalancheDesktopSettingsSourceControlSection as Settings} from "@/app/studio/settings/_components/CodevalancheDesktopSettingsTerminalSection"
        import {CodevalancheStudioPtyTerminalSurface as Terminal} from "@/app/studio/_components/CodevalancheStudioPtyTerminalSurface"
        import {useCodevalancheStudioPtySessions} from "@/app/studio/_components/useCodevalancheStudioPtySessions"
        import {fetchCodevalancheDesktopSettings,saveCodevalancheDesktopSettings} from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
        import {patchCodevalancheSettingsGroup} from "@/app/studio/settings/_components/codevalancheSettingsSchema"
        const owner={kind:"user",seam:"user_terminal_ui",agentId:null,agentLabel:null,agentRunId:null}
        const plans=[], live=[], forbidden=[], listeners=new Set()
        Object.assign(window,{plans,live,forbidden,emit:event=>listeners.forEach(on=>on(event)),codevalancheDesktop:{platform:"win32",pty:{
          async plan(request) {
            plans.push(request)
            const sessionId="s"+plans.length
            if (window.hold) await new Promise(resolve => window.resume=resolve)
            return {ok:true,sessionId,plan:{...request,shell:request.shell??"powershell",cwd:request.workspaceRoot,owner,risk:window.block?"blocked":"allow"}}
          },
          async start({sessionId}) {
            const request=plans[Number(sessionId.slice(1))-1]
            const record={...request,shell:request.shell??"powershell",cwd:request.workspaceRoot,owner,sessionId,pid:1000+plans.length,startedAt:"2026-01-01T00:00:00Z"}
            live.push(record)
            return {ok:true,...record}
          },
          async list(){return {ok:true,sessions:[...live],ended:[]}},
          subscribe(on){listeners.add(on);return ()=>listeners.delete(on)}, async resize(){return {ok:true}},
          async replay(){return {ok:true,replay:{data:"",fromOffset:0,toOffset:0,truncated:false}}},
          async write(){forbidden.push("write")},async close(){forbidden.push("close")},async interrupt(){forbidden.push("interrupt")}
        }}})

        function Inspect(props) {
          window.controller=useCodevalancheStudioPtySessions({...props,preferredShell:"cmd"})
          return null
        }
        function App() {
          const [project,select]=useState({workspaceId:"alpha",workspaceRoot:"C:/synthetic/alpha"})
          window.select=(workspaceId,workspaceRoot)=>select({workspaceId,workspaceRoot})
          const props={workspaceRoot:project.workspaceRoot,conversation:{workspaceId:project.workspaceId,conversationId:"fixture"}}
          const [settings,show]=useState(null)
          useEffect(()=>{fetchCodevalancheDesktopSettings().then(result=>show(result.settings))},[])
          async function save(next) {
            const result=await saveCodevalancheDesktopSettings(patchCodevalancheSettingsGroup(settings,"terminal",next))
            if(!result.ok)throw Error("synthetic preference write failed")
            show(result.settings)
            window.dispatchEvent(new CustomEvent("codevalanche-desktop-settings-changed",{detail:{settingsResult:result}}))
          }
          if (location.search === "?inspect") return <Inspect {...props}/>
          return <TooltipProvider>
            {settings && <Settings showTerminal terminalSettings={settings.terminal} settings={null} isSaving={false} canSave onTerminalChange={save}/>}
            <Terminal {...props} autoOpen/>
          </TooltipProvider>
        }
        createRoot(document.querySelector("main")).render(<App/>)
      `,
    },
    bundle: true, charset: "utf8", write: false, jsx: "automatic", platform: "browser", loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"' },
  })
  script = bundle.outputFiles[0].text
  browser = await chromium.launch({ headless: true })
})
after(async () => { await browser?.close() })

const ps = { shell: "powershell", label: "PowerShell", executablePath: "C:/synthetic/powershell.exe" }
const cmd = { shell: "cmd", label: "Command Prompt", executablePath: "C:/synthetic/cmd.exe" }

async function fixture(t: TestContext, shells = [ps, cmd], inspect = false, slowDetection = false) {
  const page = await browser.newPage({ locale: "en-US" })
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on("pageerror", error => { errors.push(error.message); t.diagnostic(error.message) })
  t.after(async () => {
    const forbidden = await page.evaluate("window.forbidden")
    await page.close()
    assert.deepEqual(errors, [])
    assert.deepEqual(forbidden, [])
  })
  const defaults = createDefaultCodevalancheDesktopSettings()
  const disk = { settings: { ...defaults, terminal: { ...defaults.terminal, integratedShell: "cmd" } }, writes: 0, shells }
  const detection = Promise.withResolvers<void>()
  await page.route("**/*", async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (path === "/") return route.fulfill({ contentType: "text/html", body: "<main></main>" })
    if (path.endsWith("/terminal-shells")) {
      if (slowDetection) await detection.promise
      return route.fulfill({ json: { ok: true, shells: disk.shells } })
    }
    if (path.endsWith("/codevalanche-desktop/settings")) {
      if (req.method() === "PUT") { disk.settings = req.postDataJSON(); disk.writes++ }
      return route.fulfill({ json: { ok: true, settings: disk.settings, source: "file", writable: true, revision: String(disk.writes) } })
    }
    return route.fulfill({ status: 404, json: { ok: false } })
  })
  const start = async () => {
    await page.goto("http://terminal.invalid/" + (inspect ? "?inspect" : ""))
    await page.addScriptTag({ content: script })
    if (slowDetection) {
      await page.getByTestId("terminal-settings-group").waitFor()
      await expect(page.getByTestId("codevalanche-studio-pty-new")).toHaveCount(0)
      assert.equal(await page.evaluate("plans.length"), 0)
      detection.resolve()
    }
    await page.waitForFunction(inspect ? "!!window.controller" : "window.live?.length===1")
  }
  await start()
  return { page, disk, start }
}

test("a shell choice survives a project change and reload, while each PTY starts in its project's folder", async t => {
  const { page, disk, start } = await fixture(t)
  const picker = page.getByTestId("terminal-integrated-shell")
  await expect(picker).toContainText("Command Prompt")
  await picker.click()
  await page.getByRole("option", { name: "PowerShell", exact: true }).click()
  await expect(picker).toContainText("PowerShell")
  assert.equal(disk.settings.terminal.integratedShell, "powershell")
  await page.evaluate("select('beta','C:/synthetic/beta')")
  await page.waitForFunction("live.length===2")
  await page.evaluate("select('alpha','C:/synthetic/alpha')")
  await page.getByTestId("codevalanche-studio-pty-new").click()
  await page.waitForFunction("live.length===3")
  assert.deepEqual(await page.evaluate("live.map(s=>[s.workspaceId,s.cwd,s.shell])"), [
    ["alpha", "C:/synthetic/alpha", "cmd"], ["beta", "C:/synthetic/beta", "powershell"], ["alpha", "C:/synthetic/alpha", "powershell"],
  ])
  await start()
  assert.deepEqual(await page.evaluate("live.map(s=>[s.workspaceId,s.cwd,s.shell])"), [["alpha", "C:/synthetic/alpha", "powershell"]])
  await page.evaluate("select('beta','C:/synthetic/beta')")
  await page.waitForFunction("live.length===2")
  assert.deepEqual(await page.evaluate("live.map(s=>[s.workspaceId,s.cwd,s.shell])"), [
    ["alpha", "C:/synthetic/alpha", "powershell"], ["beta", "C:/synthetic/beta", "powershell"],
  ])
  assert.equal(disk.writes, 1)
})

test("manual opening waits for detection before applying the saved shell", async t => {
  const { page } = await fixture(t, [ps, cmd], false, true)
  await page.getByTestId("codevalanche-studio-pty-new").click()
  await page.waitForFunction("live.length===2")
  assert.deepEqual(await page.evaluate("live.map(s=>s.shell)"), ["cmd", "cmd"])
})

test("a stale probe cannot undo a successful retry", async t => {
  const { page } = await fixture(t, [ps])
  const first = page.waitForRequest(req => req.url().endsWith("/terminal-shells"))
  const release = Promise.withResolvers<void>()
  let count = 0
  await page.route("**/terminal-shells", async route => {
    if (++count === 1) {
      await release.promise
      return route.fulfill({ json: { ok: true, shells: [ps] } })
    }
    return route.fulfill({ json: { ok: true, shells: [cmd] } })
  })
  const notice = page.getByTestId("codevalanche-studio-pty-shell-preference-notice")
  await notice.getByRole("button").click()
  await first
  await page.getByTestId("terminal-settings-group").getByRole("button").click()
  await expect(notice).toHaveCount(0)
  const done = page.waitForEvent("requestfinished", req => req.url().endsWith("/terminal-shells"))
  release.resolve()
  await done
  await page.getByTestId("codevalanche-studio-pty-new").click()
  await page.waitForFunction("live.length===2")
  assert.equal(await page.evaluate("plans[1].shell"), "cmd")
  await expect(notice).toHaveCount(0)
})

test("a second project on the same folder opens its own shell", async t => {
  const { page } = await fixture(t)
  await page.evaluate("select('beta','C:/synthetic/alpha')")
  await page.waitForFunction("live.length===2")
  assert.deepEqual(await page.evaluate("live.map(s=>s.workspaceId)"), ["alpha", "beta"])
})

test("a delayed host plan keeps the original project root on its tab", async t => {
  const { page } = await fixture(t, [ps, cmd], true)
  await page.evaluate("window.hold=true;void controller.openSession()")
  await page.waitForFunction("!!window.resume")
  await page.evaluate("select('beta','C:/synthetic/beta')")
  await page.waitForFunction("controller.conversationKey.startsWith('beta')")
  await page.evaluate("resume()")
  await page.waitForFunction("live.length===1")
  assert.equal(await page.evaluate("controller.sessions.length"), 0)
  await page.evaluate("select('alpha','C:/synthetic/alpha')")
  await page.waitForFunction("controller.sessions.length===1")
  assert.deepEqual(await page.evaluate("controller.sessions.map(s=>[s.workspaceRoot,s.cwd])"), [["C:/synthetic/alpha", "C:/synthetic/alpha"]])
})

test("missing saved shell names the fallback and can be rechecked without rewriting settings", async t => {
  const { page, disk } = await fixture(t, [ps])
  const notice = page.getByTestId("codevalanche-studio-pty-shell-preference-notice")
  assert.equal(await page.evaluate("live[0].shell"), "powershell")
  assert.match(await notice.innerText(), /Command Prompt/)
  assert.match(await notice.innerText(), /PowerShell/)
  await expect(page.getByTestId("terminal-settings-group")).toContainText("Auto (PowerShell)")
  await expect(page.getByTestId("terminal-integrated-shell")).toContainText("Command Prompt")
  disk.shells = [ps, cmd]
  await notice.getByRole("button").click()
  await expect(notice).toHaveCount(0)
  await expect(page.getByTestId("terminal-integrated-shell")).not.toContainText("not installed")
  await page.getByTestId("codevalanche-studio-pty-new").click()
  await page.waitForFunction("live.length===2")
  assert.deepEqual(await page.evaluate("live.map(s=>s.shell)"), ["powershell", "cmd"])
  assert.equal(disk.writes, 0)
})

test("a missing preference can be replaced with Auto, but cannot be chosen as an installed shell", async t => {
  const { page, disk, start } = await fixture(t, [ps])
  const picker = page.getByTestId("terminal-integrated-shell")
  await picker.click()
  await expect(page.getByRole("option", { name: /Command Prompt/ })).toHaveCount(0)
  await page.getByRole("option", { name: "Auto (PowerShell)" }).click()
  await expect(picker).toContainText("Auto (PowerShell)")
  assert.equal(disk.settings.terminal.integratedShell, "auto")
  await start()
  await expect(picker).toContainText("Auto (PowerShell)")
  await expect(page.getByTestId("codevalanche-studio-pty-shell-preference-notice")).toHaveCount(0)
  assert.equal(disk.writes, 1)
})

test("a successful empty probe offers a retry and recovery in Settings reaches the next session", async t => {
  const { page, disk } = await fixture(t, [])
  const group = page.getByTestId("terminal-settings-group")
  await expect(group).toContainText("could not detect")
  await expect(group).toContainText("Command Prompt")
  assert.equal(await page.evaluate("plans[0].shell"), undefined)
  disk.shells = [cmd]
  await group.getByRole("button").click()
  await expect(page.getByTestId("terminal-integrated-shell")).toContainText("Command Prompt")
  await page.getByTestId("codevalanche-studio-pty-new").click()
  await page.waitForFunction("live.length===2")
  assert.equal(await page.evaluate("plans[1].shell"), "cmd")
  assert.equal(disk.writes, 0)
})

test("malformed detection cannot advertise an unknown executable or override a native refusal", async t => {
  const { page, disk } = await fixture(t, [{ ...ps, shell: "unexpected", label: "unknown executable" }])
  await expect(page.getByTestId("terminal-integrated-shell")).toHaveCount(0)
  await expect(page.getByTestId("codevalanche-studio-pty-shells-read-failed")).toBeVisible()
  assert.equal(await page.evaluate("plans[0].shell"), undefined)
  disk.shells = [cmd]
  await page.getByTestId("terminal-settings-group").getByRole("button").click()
  await expect(page.getByTestId("terminal-integrated-shell")).toContainText("Command Prompt")
  await page.evaluate("window.block=true")
  await page.getByTestId("codevalanche-studio-pty-new").click()
  await expect(page.getByTestId("codevalanche-studio-pty-error")).toBeVisible()
  assert.equal(await page.evaluate("plans[1].shell"), "cmd")
  assert.equal(await page.evaluate("live.length"), 1)
  assert.equal(disk.writes, 0)
})

test("the state of an ended shell sits under its output, never over it", async t => {
  const { page } = await fixture(t)
  const styles = `${await readFile("app/globals.css", "utf8")}\n@source "./studio/_components/CodevalancheStudioPtyTerminalSurface.tsx";\n`
  const { css } = await postcss([tailwind({ optimize: false })]).process(styles, { from: path.resolve("app/terminal-fixture.css") })
  await page.addStyleTag({ content: `${css}\n[data-testid="codevalanche-studio-pty-surface"] { height: 400px !important }` })
  const state = page.getByTestId("codevalanche-studio-pty-not-ready")
  const output = page.getByTestId("codevalanche-studio-pty-viewport")
  await expect(state).toHaveCount(0)
  const running = await output.boundingBox()
  await page.evaluate("emit({type:'exit',sessionId:'s1',exitCode:130,signal:null,endedAt:'2026-01-01T00:01:00Z'})")
  await expect(state).toHaveText("Ended") // Never the exit code itself.
  const [ended, label] = [await output.boundingBox(), await state.boundingBox()]
  assert.ok(running && ended && label && ended.height > 200)
  assert.ok(label.y >= ended.y + ended.height, `the label (${label.y}) starts under the output (${ended.y + ended.height})`)
  assert.equal(ended.y, running.y, "what was printed does not move")
})
