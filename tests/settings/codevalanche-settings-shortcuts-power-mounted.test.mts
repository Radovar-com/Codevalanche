import assert from "node:assert/strict"
import { before, after, test } from "node:test"
import { build } from "esbuild"
import { chromium, type Browser } from "playwright"

let browser: Browser
let script: string
before(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(), loader: "tsx",
      contents: `
        import {createRoot} from "react-dom/client"
        import {useState} from "react"
        import {patchCodevalancheSettingsGroup} from "./app/studio/settings/_components/codevalancheSettingsSchema"
        import {CodevalancheKeyboardShortcutsPanel} from "./app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel"
        import {CodevalancheDesktopSettingsPowerSection} from "./app/studio/settings/_components/CodevalancheDesktopSettingsPowerSection"
        import {useCodevalancheKeymap} from "./lib/ui/codevalancheKeymapRuntime"
        import {useCodevalancheDesktopMenuKeyboard} from "./app/studio/_components/useCodevalancheDesktopMenuKeyboard"
        import {useCodevalancheStudioKeyboard} from "./app/studio/_components/useCodevalancheStudioKeyboard"
        window.writes = []
        window.actions = []
        window.powerReads = []
        window.codevalancheDesktop = {
          enabled: true, platform: 'windows', capabilities: {menuKeymap:true},
          menuKeymap: {
            get: async () => ({ok:true, keymap:JSON.parse(localStorage.host ?? '{}')}),
            set: async (overrides, keymap) => {
              window.writes.push({overrides,keymap})
              if (window.refuse) return {ok:false}
              localStorage.host = JSON.stringify(keymap)
              return {ok:true,persisted:true,count:Object.keys(overrides).length,keymapCount:Object.keys(keymap).length}
            }
          },
          power: {
            getStatus: async () => {
              window.powerReads.push(window.statusReply.status?.powerSource)
              return window.statusReply
            },
            onEvent: () => () => {}
          }
        }
        function Example() {
          const keymap = useCodevalancheKeymap()
          const state = {keymap,sidePanelOpen:false,paletteOpen:false}
          useCodevalancheDesktopMenuKeyboard({...state,menuActionRef:{current:id=>window.actions.push(id)}})
          useCodevalancheStudioKeyboard({...state,onCommand:id=>{window.actions.push(id);return true}})
          const [settings, change] = useState(() => patchCodevalancheSettingsGroup({}, "power", {
            keepAwakeDuringActiveTasks:window.initialPower,
          }))
          return <>
            <button id="outside">Outside</button>
            <textarea id="terminal" data-codevalanche-keyboard-surface="terminal"/>
            <CodevalancheDesktopSettingsPowerSection settings={settings.power} isSaving={false} canSave={true}
              onChange={next=>{
                const updated = patchCodevalancheSettingsGroup(settings,"power",next)
                window.writes.push(updated.power)
                change(updated)
              }} />
            <CodevalancheKeyboardShortcutsPanel/>
          </>
        }
        createRoot(document.querySelector('main')).render(<Example/>)
      `,
    },
    bundle: true, charset: "utf8", write: false, jsx: "automatic", platform: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  })
  script = bundle.outputFiles[0].text
  browser = await chromium.launch({ headless: true })
})
after(async () => { await browser?.close() })

async function mount(t: import("node:test").TestContext, initialPower: unknown = false, ok = false, capable = true) {
  const page = await browser.newPage({ locale: "en-US" })
  t.after(() => page.close())
  page.setDefaultTimeout(4000)
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  t.after(() => assert.deepEqual(errors, []))
  await page.route("**/*", route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType:"text/html", body:"<main></main>" }) : route.abort())
  await page.goto("http://fixture.invalid/")
  await page.evaluate(({ initialPower, ok, capable }) => { Object.assign(window, {
    initialPower, statusReply: ok
      ? {ok, authorityAvailable:true, activeTaskCount:0, holdReason:"setting_off", activityState:"active",
        status:{type:"status",held:false,activeTaskCount:0,powerSource:"dc",lidCloseAction:"sleep",
          capabilities:{systemRequiredRequest:capable,lidPolicyRead:true}, scope:"system_required_only",
          preventsIdleSleep:true,preventsDisplaySleep:false,overridesManualSleep:false,overridesLidClose:false,
          overridesShutdown:false,overridesLowBattery:false,overridesPolicy:false,executesWhileSuspended:false}}
      : {ok, authorityAvailable:true, activeTaskCount:0, error:"host_frame_refused"},
  }) }, { initialPower, ok, capable })
  await page.addScriptTag({ content:script })
  await page.locator('[data-shortcut-id="menu-settings"]').waitFor()
  return page
}

test("a refusal cannot enable keep-awake even when the host is installed", async t => {
  const page = await mount(t)
  const control = page.getByRole("switch")
  assert.equal(await control.isEnabled(), false)
  assert.deepEqual(await page.evaluate("writes"), [])
})

test("an unavailable request capability and a truthy string cannot opt in", async t => {
  const page = await mount(t, "true", true, false)
  const control = page.getByRole("switch")
  assert.equal(await control.isChecked(), false)
  assert.equal(await control.isEnabled(), false)
  assert.deepEqual(await page.evaluate("writes"), [])
})

test("an existing preference can always be turned off after a host refusal", async t => {
  const page = await mount(t, true)
  const control = page.getByRole("switch")
  await control.click()
  assert.deepEqual(await page.evaluate("writes"), [{keepAwakeDuringActiveTasks:false}])
  assert.equal(await control.isEnabled(), false)
})

test("battery status alone never enables the preference", async t => {
  const page = await mount(t, false, true)
  const control = page.getByRole("switch")
  assert.deepEqual(await page.evaluate("writes"), [])
  await page.evaluate("statusReply.status.powerSource='ac'")
  await control.click()
  await page.waitForFunction("powerReads.length===2")
  await page.evaluate("statusReply.status.powerSource='dc'")
  await control.click()
  await page.waitForFunction("powerReads.length===3")
  assert.deepEqual(await page.evaluate("powerReads"), ["dc","ac","dc"])
  assert.deepEqual(await page.evaluate("writes"), [{keepAwakeDuringActiveTasks:true},{keepAwakeDuringActiveTasks:false}])
})

test("the palette name finds the matching desktop shortcut", async t => {
  const page = await mount(t)
  await page.locator('input').first().fill("Open files")
  assert.equal(await page.locator('[data-shortcut-id="menu-toggle-file-tree"]').count(), 1)
  await page.locator('input').first().fill("console")
  assert.equal(await page.locator('[data-shortcut-id="menu-open-terminal"]').count(), 1)
})

test("rejecting an unsupported key clears the recorded candidate", async t => {
  const page = await mount(t)
  const row = page.locator('[data-shortcut-id="menu-settings"]')
  await row.getByRole("button").first().click()
  await page.keyboard.press("Control+Shift+F8")
  await page.keyboard.press("Control+w")
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.evaluate("writes"), [])
  await page.getByTestId("codevalanche-shortcut-recorder").evaluate(field =>
    field.dispatchEvent(new KeyboardEvent("keydown", {key:"AudioVolumeUp",ctrlKey:true,bubbles:true})))
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.evaluate("writes"), [])
})

test("terminal-only conditions cannot claim Ctrl+C, but the same key works outside", async t => {
  const page = await mount(t)
  const row = page.locator('[data-shortcut-id="command-palette"]')
  await row.getByRole("button").first().click()
  await page.keyboard.press("Control+c")
  const condition = page.getByTestId("codevalanche-shortcut-condition")
  await condition.click()
  await page.getByRole("option", {name:/only while a terminal/i}).click()
  await row.getByRole("button", {name:"Save"}).click()
  assert.deepEqual(await page.evaluate("writes"), [])
  await condition.click()
  await page.getByRole("option", {name:/only while no terminal/i}).click()
  await row.getByRole("button", {name:"Save"}).click()
  await page.waitForFunction("writes.length===1")
  await page.locator("#terminal").focus()
  await page.keyboard.press("Control+c")
  assert.deepEqual(await page.evaluate("actions"), [])
  await page.locator("#outside").focus()
  await page.keyboard.press("Control+c")
  assert.deepEqual(await page.evaluate("actions"), ["command-palette"])
})

test("desktop refuses a write without advertising or dispatching it", async t => {
  const page = await mount(t)
  await page.evaluate("window.refuse=true")
  const row = page.locator('[data-shortcut-id="menu-settings"]')
  await row.getByRole("button").first().click()
  await page.keyboard.press("Control+Shift+F8")
  await page.keyboard.press("Enter")
  await page.waitForFunction("writes.length===1")
  await page.locator("#outside").focus()
  await page.keyboard.press("Control+Shift+F8")
  assert.deepEqual(await page.evaluate("actions"), [])
  assert.equal(await row.getAttribute("data-shortcut-customised"), null)
  await page.getByRole("alert").waitFor()
  await page.evaluate("window.refuse=false")
  await row.getByRole("button", {name:"Save"}).click()
  await page.waitForFunction("writes.length===2")
  await page.locator("#outside").focus()
  await page.keyboard.press("Control+Shift+F8")
  assert.deepEqual(await page.evaluate("actions"), ["settings"])
  assert.equal(await page.getByRole("alert").count(), 0)
})

test("record, warn about overlap, apply, reload, protect terminal input, unbind and restore", async t => {
  const page = await mount(t)
  const row = page.locator('[data-shortcut-id="menu-settings"]')
  await row.getByRole("button").first().click()
  await page.keyboard.press("Control+Shift+i")
  assert.doesNotMatch(await row.innerText(), /developer tools/i)
  await page.keyboard.press("Control+k")
  assert.match(await row.innerText(), /command palette/i)
  await page.keyboard.press("Control+Shift+F8")
  await page.keyboard.press("Enter")
  await page.waitForFunction("writes.length===1")
  assert.deepEqual(await page.evaluate("writes[0].overrides"), {"menu-settings":{key:"F8",modifiers:["mod","shift"]}})
  await page.locator("#outside").focus()
  await page.keyboard.press("Control+,")
  await page.keyboard.press("Control+Shift+F8")
  assert.deepEqual(await page.evaluate("actions"), ["settings"])
  await page.reload()
  await page.addScriptTag({content:script})
  await page.locator('[data-shortcut-id="menu-settings"][data-shortcut-customised]').waitFor()
  await page.locator("#terminal").focus()
  await page.keyboard.press("Control+Shift+F8")
  assert.deepEqual(await page.evaluate("actions"), [])
  await page.locator("#outside").focus()
  await page.keyboard.press("Control+Shift+F8")
  assert.deepEqual(await page.evaluate("actions"), ["settings"])
  await row.getByRole("button").nth(1).click()
  await page.waitForFunction("writes.length===1")
  assert.deepEqual(await page.evaluate("writes[0].overrides"), {"menu-settings":null})
  await page.keyboard.press("Control+Shift+F8")
  assert.deepEqual(await page.evaluate("actions"), ["settings"])
  await row.getByRole("button").last().click()
  await page.waitForFunction("writes.length===2")
  assert.deepEqual(await page.evaluate("writes[1]"), {overrides:{},keymap:{}})
  await page.keyboard.press("Control+,")
  assert.deepEqual(await page.evaluate("actions"), ["settings","settings"])
})
