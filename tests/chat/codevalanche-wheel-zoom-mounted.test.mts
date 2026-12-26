// Ctrl+wheel zooms the whole window (Maintainer, 22 Dec 2026), through the shell action the keyboard already runs.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheLiveVisualDocument, buildCodevalancheLiveVisualFrameResponseHeaders } from "../../lib/desktop/codevalancheDesktopLiveVisualFrame.ts"
import { buildCodevalanchePageFrameShellDocument, CODEVALANCHE_PAGE_FRAME_ROUTE } from "../../lib/desktop/codevalancheDesktopPageFrame.ts"
import { readCodevalanchePageFrameMessage } from "../../lib/desktop/codevalanchePageFrameMessages.ts"

const origin = "http://codevalanche-component.test"
const report = "<!doctype html><html><body style='height:3000px'><h1>Raport lunar</h1></body></html>"

for (const platform of ["windows", "linux"]) test(`${platform}: Ctrl+wheel steps the window zoom everywhere but the board`, async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { Terminal } from "@xterm/xterm"
      import { useCodevalancheWheelZoom } from "@/app/studio/_components/useCodevalancheDesktopMenuKeyboard"
      import { CodevalancheStudioPageFrame } from "@/app/studio/_components/CodevalancheStudioPageFrame"
      window.steps = []
      window.boardWheels = 0
      window.codevalancheDesktop = { enabled: true, source: "local-sidecar", platform: "${platform}",
        windowControls: { runMenuShellAction: id => { window.steps.push(id); return Promise.resolve({ ok: true }) } } }
      function App() {
        useCodevalancheWheelZoom()
        const terminal = React.useRef(null)
        React.useEffect(() => {
          const term = new Terminal({ rows: 6, cols: 40 })
          term.open(terminal.current)
          term.write(Array.from({ length: 60 }, (_, i) => "line " + i).join("\\r\\n"))
          window.term = term
        }, [])
        return <>
          <div data-testid="chat" style={{ height: 120, overflow: "auto" }}><div style={{ height: 2000 }}>chat</div></div>
          <textarea data-testid="composer" />
          <div data-testid="terminal" ref={terminal} style={{ height: 120, overflow: "hidden" }} />
          <div data-testid="board" data-own-wheel-zoom style={{ height: 60 }} onWheel={() => { window.boardWheels++ }}>board</div>
          <div style={{ height: 160, display: "flex" }}><CodevalancheStudioPageFrame title="Raport" source={${JSON.stringify(report)}} /></div>
        </>
      }
      window.show = () => createRoot(document.getElementById("root")).render(<App />)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin })
  page.setDefaultTimeout(10000)
  await page.route(origin + CODEVALANCHE_PAGE_FRAME_ROUTE, route => route.fulfill({
    headers: buildCodevalancheLiveVisualFrameResponseHeaders(), body: buildCodevalanchePageFrameShellDocument() }))
  await page.evaluate("window.show()")
  await page.getByTestId("artifact-html").contentFrame().getByText("Raport lunar").waitFor()
  const steps = async (expected: number) => {
    if (expected) await page.waitForFunction("window.steps.length > 0")
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    return await page.evaluate("window.steps.splice(0)") as string[]
  }
  const scrolled = () => page.getByTestId("chat").evaluate(node => node.scrollTop)
  const terminalLine = () => page.evaluate("window.term.buffer.active.viewportY") as Promise<number>

  // Without Ctrl the wheel only scrolls.
  await page.getByTestId("chat").hover()
  await page.mouse.wheel(0, 120)
  assert.deepEqual(await steps(0), [])
  await page.waitForFunction("document.querySelector('[data-testid=chat]').scrollTop === 120")
  const chatTop = await scrolled()
  const line = await terminalLine()
  assert.ok(line > 0)

  await page.keyboard.down("Control")
  for (const place of ["chat", "composer", "terminal", "artifact-html"]) {
    await page.getByTestId(place).hover()
    await page.mouse.wheel(0, -120)
    assert.deepEqual(await steps(1), ["menu-zoom-in"], place)
    await page.mouse.wheel(0, 120)
    assert.deepEqual(await steps(1), ["menu-zoom-out"], place)
  }
  assert.equal(await scrolled(), chatTop)
  assert.equal(await terminalLine(), line)

  // The board zooms its own drawing.
  await page.getByTestId("board").hover()
  await page.mouse.wheel(0, -120)
  assert.deepEqual(await steps(0), [])
  assert.equal(await page.evaluate("window.boardWheels"), 1)

  // A trackpad pinch: small amounts make one step, and turning back starts over.
  // (A driven mouse always reports whole notches, so these events are made in the page.)
  const pinch = (...amounts: number[]) => page.getByTestId("chat").evaluate((node, list) => {
    for (const wheelDeltaY of list) node.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, wheelDeltaY } as WheelEventInit))
  }, amounts)
  await pinch(30, 30, 30, 30)
  assert.deepEqual(await steps(1), ["menu-zoom-in"])
  await pinch(90, -90)
  assert.deepEqual(await steps(0), [])

  // Measured in the real window: at 250% one notch arrives as 48, and it is still one step.
  await page.evaluate(() => Object.defineProperty(window, "outerWidth", { value: window.innerWidth * 2.5 }))
  await pinch(48)
  assert.deepEqual(await steps(1), ["menu-zoom-in"])
  await pinch(-48)
  assert.deepEqual(await steps(1), ["menu-zoom-out"])
  await page.keyboard.up("Control")
  assert.deepEqual(errors, [])
})

// Every frame says when a wheel reached it, after anything it passed on to the window.
const seen = "<script>addEventListener('wheel', () => top.postMessage('seen', '*'))</script>"

test("Ctrl+wheel over a preview, a frame inside it and a chat drawing reaches the window, once", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { useCodevalancheWheelZoom } from "@/app/studio/_components/useCodevalancheDesktopMenuKeyboard"
      window.steps = []
      window.seen = 0
      addEventListener("message", event => { if (event.data === "seen") window.seen++ })
      window.codevalancheDesktop = { enabled: true, source: "local-sidecar", platform: "windows",
        windowControls: { runMenuShellAction: id => { window.steps.push(id); return Promise.resolve({ ok: true }) } } }
      const frame = { border: 0, width: 300, height: 100 }
      function App() {
        useCodevalancheWheelZoom()
        const draw = event => event.currentTarget.contentWindow.postMessage(${JSON.stringify(buildCodevalancheLiveVisualDocument("html", "<p>Desen</p>" + seen))}, "*")
        return <>
          <iframe data-testid="preview" src="http://preview.test/" sandbox="allow-scripts" style={frame} />
          <div><iframe data-testid="visual" src="http://preview.test/visual" sandbox="allow-scripts" onLoad={draw} style={frame} /></div>
          <div><iframe data-testid="own" src="http://preview.test/own" style={frame} /></div>
          <div data-own-wheel-zoom><iframe data-testid="board" src="http://preview.test/" style={frame} /></div>
        </>
      }
      window.show = () => createRoot(document.getElementById("root")).render(<App />)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin })
  page.setDefaultTimeout(10000)
  // The shell injects this file into every frame.
  await page.context().addInitScript(readFileSync(new URL("../../desktop/src-tauri/src/window/frame_wheel_zoom.js", import.meta.url), "utf8"))
  const pages: Record<string, string> = {
    "/": "<body style='margin:0'><div style='height:50px'>Site</div><iframe src='http://nested.test/' style='border:0;width:300px;height:50px'></iframe>" + seen,
    "/visual": "<script>onmessage = e => { document.open(); document.write(e.data); document.close() }</script>",
    "/own": "<body>Harta<script>addEventListener('wheel', e => e.preventDefault(), { passive: false, capture: true })</script>" + seen,
  }
  await page.route("http://preview.test/**", route => route.fulfill({ contentType: "text/html", body: pages[new URL(route.request().url()).pathname] }))
  await page.route("http://nested.test/**", route => route.fulfill({ contentType: "text/html", body: "<p>Clip</p>" + seen }))
  await page.evaluate("window.show()")
  await page.getByTestId("visual").contentFrame().getByText("Desen").waitFor()
  await page.getByTestId("board").contentFrame().frameLocator("iframe").getByText("Clip").waitFor()
  await page.getByTestId("preview").contentFrame().frameLocator("iframe").getByText("Clip").waitFor()

  const wheel = async (place: string, y: number) => {
    const box = await page.getByTestId(place).boundingBox()
    await page.mouse.move(box!.x + 40, box!.y + y)
    await page.mouse.wheel(0, -120)
    await page.waitForFunction("window.seen === 1")
    await page.evaluate("window.seen = 0")
    return await page.evaluate("window.steps.splice(0)")
  }
  assert.deepEqual(await wheel("preview", 25), [])
  await page.keyboard.down("Control")
  assert.deepEqual(await wheel("preview", 25), ["menu-zoom-in"])
  assert.deepEqual(await wheel("preview", 75), ["menu-zoom-in"], "a frame inside the preview")
  assert.deepEqual(await wheel("visual", 25), ["menu-zoom-in"], "a drawing, after document.write")
  assert.deepEqual(await wheel("own", 25), [], "a page that zooms its own content keeps the wheel")
  assert.deepEqual(await wheel("board", 25), [], "the board zooms its own drawing")

  // A frame the pointer is not over cannot zoom the window.
  await page.getByTestId("visual").hover()
  const site = page.frames().find(frame => frame.url() === "http://preview.test/")!
  await site.evaluate(() => {
    window.top!.postMessage({ type: "cv-frame-wheel-zoom", delta: 120 }, "*")
    window.top!.postMessage("seen", "*")
  })
  await page.waitForFunction("window.seen === 1")
  assert.deepEqual(await page.evaluate("window.steps"), [])
  await page.keyboard.up("Control")
  assert.deepEqual(errors, [])
})

test("a page can ask for at most one zoom step per message", () => {
  assert.deepEqual(readCodevalanchePageFrameMessage({ type: "cv-page-wheel-zoom", delta: -9000 }), { wheelZoom: -120 })
  assert.deepEqual(readCodevalanchePageFrameMessage({ type: "cv-page-wheel-zoom", delta: 40 }), { wheelZoom: 40 })
  for (const delta of [NaN, Infinity, "120", null]) assert.equal(readCodevalanchePageFrameMessage({ type: "cv-page-wheel-zoom", delta }), null)
  assert.equal(readCodevalanchePageFrameMessage({ type: "cv-page-wheel-zoom", delta: 1, extra: 1 }), null)
})
