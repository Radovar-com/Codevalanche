// Who owns a key while the terminal has focus (contract CF17-keyboard): the
// real desktop-menu and Studio keyboard hooks with a real xterm in Chromium.
// A key the shell reads goes to the shell and nowhere else; a key the terminal
// does not send still runs its menu row from inside the terminal.
import assert from "node:assert/strict"
import { after, before, test, type TestContext } from "node:test"
import { build } from "esbuild"
import { chromium, type Browser } from "@playwright/test"

let browser: Browser
let script: string
before(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(), loader: "tsx",
      contents: `
        import {useEffect, useRef} from "react"
        import {createRoot} from "react-dom/client"
        import {Terminal} from "@xterm/xterm"
        import {CODEVALANCHE_KEYBOARD_CONTEXT_ATTRIBUTE} from "./lib/ui/keyboard-keymap"
        import {useCodevalancheDesktopMenuKeyboard} from "./app/studio/_components/useCodevalancheDesktopMenuKeyboard"
        import {useCodevalancheStudioKeyboard} from "./app/studio/_components/useCodevalancheStudioKeyboard"
        window.actions = []
        window.bytes = []
        window.codevalancheDesktop = {
          enabled: true, platform: window.shellPlatform, capabilities: {},
          windowControls: {runMenuShellAction: id => { window.actions.push(id) }},
        }
        const surface = {[CODEVALANCHE_KEYBOARD_CONTEXT_ATTRIBUTE]: "terminal"}
        function Studio() {
          const host = useRef(null)
          const state = {keymap: {}, sidePanelOpen: false, paletteOpen: false}
          useCodevalancheDesktopMenuKeyboard({...state, menuActionRef: {current: id => window.actions.push(id)}})
          useCodevalancheStudioKeyboard({...state, onCommand: id => { window.actions.push(id); return true }})
          useEffect(() => {
            const terminal = new Terminal({cols: 40, rows: 5})
            terminal.open(host.current)
            terminal.onData(data => window.bytes.push(data))
            window.ready = true
            return () => terminal.dispose()
          }, [])
          return <>
            <button id="outside">Outside</button>
            <div id="shell" {...surface} ref={host}/>
            <textarea id="plain" {...surface}/>
          </>
        }
        const root = createRoot(document.querySelector("main"))
        root.render(<Studio/>)
        window.closeStudio = () => root.unmount()
      `,
    },
    bundle: true, charset: "utf8", write: false, jsx: "automatic", platform: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  })
  script = bundle.outputFiles[0]!.text
  browser = await chromium.launch({ headless: true })
})
after(async () => { await browser?.close() })

type Surface = "#outside" | "#shell textarea" | "#plain"
async function mount(t: TestContext, platform: "windows" | "linux" | "macos" = "windows") {
  const page = await browser.newPage({ locale: "en-US" })
  t.after(() => page.close())
  page.setDefaultTimeout(4_000)
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  t.after(() => assert.deepEqual(errors, []))
  await page.route("**/*", route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: "text/html", body: "<main></main>" }) : route.abort())
  await page.goto("http://fixture.invalid/")
  await page.evaluate(value => { Object.assign(window, { shellPlatform: value }) }, platform)
  await page.addScriptTag({ content: script })
  await page.waitForFunction("window.ready === true")
  /** One press on one surface: what the app ran, and what the shell read. */
  const press = async (surface: Surface, key: string) => {
    await page.locator(surface).focus()
    await page.evaluate("actions.length = 0; bytes.length = 0")
    await page.keyboard.press(key)
    return page.evaluate("({ran: [...actions], shell: [...bytes]})") as Promise<{ ran: string[]; shell: string[] }>
  }
  return { page, press }
}

const SHELL_KEYS = [
  { key: "Control+n", byte: "\x0e", row: "new-chat" },
  { key: "Control+f", byte: "\x06", row: "find" },
  { key: "Control+b", byte: "\x02", row: "toggle-sidebar" },
  { key: "Control+r", byte: "\x12", row: "reload-browser-page" },
  { key: "Control+j", byte: "\n", row: "toggle-terminal" },
  { key: "Control+k", byte: "\x0b", row: "command-palette" },
  { key: "F11", byte: "\x1b[23~", row: "menu-full-screen" },
] as const

test("a key the shell reads reaches the shell once and runs nothing in the app; outside the terminal it is the app's", async t => {
  const { press } = await mount(t)
  for (const { key, byte, row } of SHELL_KEYS) {
    assert.deepEqual(await press("#shell textarea", key), { ran: [], shell: [byte] }, `${key} in the terminal`)
    assert.deepEqual(await press("#outside", key), { ran: [row], shell: [] }, `${key} outside`)
  }
})

test("a key the terminal does not send runs its menu row once from inside the terminal", async t => {
  const { press } = await mount(t)
  for (const [key, row] of [["Control+Backquote", "open-terminal"], ["Control+Comma", "settings"],
    ["Control+Shift+E", "toggle-file-tree"], ["Control+Minus", "menu-zoom-out"], ["Control+Digit0", "menu-actual-size"]] as const) {
    assert.deepEqual(await press("#shell textarea", key), { ran: [row], shell: [] }, key)
  }
})

test("the app itself leaves shell keys alone, even on a terminal surface that does not stop them", async t => {
  const { press } = await mount(t)
  for (const { key, row } of SHELL_KEYS) {
    assert.deepEqual((await press("#plain", key)).ran, [], `${key} must not run ${row}`)
  }
  assert.deepEqual((await press("#plain", "Control+Backquote")).ran, ["open-terminal"])
})

test("Ctrl+Alt belongs to the shell on Linux and to the keyboard layout on Windows", async t => {
  const windows = await mount(t, "windows")
  assert.deepEqual((await windows.press("#plain", "Control+Alt+b")).ran, ["toggle-side-panel"])
  const linux = await mount(t, "linux")
  assert.deepEqual((await linux.press("#plain", "Control+Alt+b")).ran, [])
  assert.deepEqual((await linux.press("#outside", "Control+Alt+b")).ran, ["toggle-side-panel"])
})

test("with a native macOS menu the page runs no menu row, and the terminal keeps its keys", async t => {
  const { press } = await mount(t, "macos")
  assert.deepEqual(await press("#outside", "Control+n"), { ran: [], shell: [] })
  assert.deepEqual(await press("#outside", "Control+Comma"), { ran: [], shell: [] })
  assert.deepEqual(await press("#shell textarea", "Control+n"), { ran: [], shell: ["\x0e"] })
})

test("a closed Studio answers no key", async t => {
  const { page, press } = await mount(t)
  assert.deepEqual((await press("#outside", "Control+n")).ran, ["new-chat"])
  await page.evaluate("actions.length = 0; window.closeStudio()")
  await page.keyboard.press("Control+n")
  assert.deepEqual(await page.evaluate("actions"), [])
})
