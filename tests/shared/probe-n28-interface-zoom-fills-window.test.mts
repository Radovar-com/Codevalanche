// N28: at a larger interface zoom the app still fills its window, and 200% can be chosen. The Linux app draws in
// WebKitGTK, where root zoom and viewport units meet differently than in Chromium, so the real compiled stylesheet is
// measured there (skipped where WebKitWebDriver, its MiniBrowser or Xvfb is missing).
// Control: a cover pinned with `inset: 0` gives the window's size in the same units, and 100% passes today.
import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import test, { type TestContext } from "node:test"
import type { AddressInfo } from "node:net"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { normalizeCodevalancheThemeState } from "../../lib/ui/theme-state.ts"

const DRIVER = "/usr/bin/WebKitWebDriver", XVFB = "/usr/bin/Xvfb"
const BROWSER = ["x86_64-linux-gnu", "aarch64-linux-gnu"].flatMap(arch => ["4.1", "4.0", "6.0"].map(v => `/usr/lib/${arch}/webkit${v === "6.0" ? "gtk" : "2gtk"}-${v}/MiniBrowser`)).find(existsSync)

test("probe_n28: the interface zoom accepts 200% and keeps its limits", () => {
  const scale = (textScalePercent: number) => normalizeCodevalancheThemeState({ textScalePercent }).textScalePercent
  assert.equal(scale(150), 150, "control: 150% is accepted")
  assert.equal(scale(10), 90, "control: too small is raised")
  assert.equal(scale(200), 200, "200% is kept, not lowered")
})

async function webkitPage(t: TestContext, html: string) {
  const children: ChildProcess[] = []
  const server = createServer((_request, response) => { response.setHeader("content-type", "text/html; charset=utf-8"); response.end(html) })
  t.after(() => { server.closeAllConnections(); server.close(); for (const child of children.reverse()) child.kill("SIGTERM") })
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
  const screen = spawn(XVFB, ["-displayfd", "3", "-screen", "0", "1440x900x24"], { stdio: ["ignore", "ignore", "ignore", "pipe"] })
  children.push(screen)
  const display = await new Promise<string>((done, fail) => { screen.once("exit", () => fail(Error("Xvfb ended"))); screen.stdio[3]!.once("data", (data: Buffer) => done(data.toString().trim())) })
  const free = createServer(); await new Promise<void>(done => free.listen(0, "127.0.0.1", done))
  const port = (free.address() as AddressInfo).port; await new Promise(done => free.close(done))
  children.push(spawn(DRIVER, [`--port=${port}`, "--host=127.0.0.1"], { stdio: "ignore", env: { ...getEnvironment(), DISPLAY: `:${display}`,
    LIBGL_ALWAYS_SOFTWARE: "1", WEBKIT_DISABLE_COMPOSITING_MODE: "1", WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS: "1" } }))
  const call = async (method: string, path: string, body?: object) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) })
    const answer = await response.json() as { value: any }
    if (!response.ok) throw Error(JSON.stringify(answer))
    return answer.value
  }
  for (const end = Date.now() + 10_000; ;) { try { await call("GET", "/status"); break } catch (error) { if (Date.now() > end) throw error; await new Promise(done => setImmediate(done)) } }
  const { sessionId } = await call("POST", "/session", { capabilities: { alwaysMatch: { "webkitgtk:browserOptions": { binary: BROWSER, args: ["--automation"] } } } })
  await call("POST", `/session/${sessionId}/url`, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` })
  return { run: (script: string, ...args: unknown[]) => call("POST", `/session/${sessionId}/execute/sync`, { script, args }),
    close: () => call("DELETE", `/session/${sessionId}`) }
}

test("probe_n28: in WebKitGTK the app fills the window at 100% and at 150%", { skip: !BROWSER || !existsSync(DRIVER) || !existsSync(XVFB) }, async t => {
  const page = await webkitPage(t, `<!doctype html><html><head><style>${await motionRegressionCss()}</style></head><body class="studio-viewport-active">
    <div id="window" style="position:fixed;inset:0"></div><div id="app" data-studio-viewport="true" class="fixed" style="left:0;top:0"></div></body></html>`)
  const filled = (scale: number): Promise<{ width: number; height: number }> => page.run(`document.documentElement.style.setProperty("--ui-text-scale", String(arguments[0]));
    const app = document.getElementById("app").getBoundingClientRect(), full = document.getElementById("window").getBoundingClientRect();
    return { width: Math.round(100 * app.width / full.width), height: Math.round(100 * app.height / full.height) }`, scale)
  assert.deepEqual(await filled(1), { width: 100, height: 100 }, "control: at 100% the app is the window")
  assert.deepEqual(await filled(1.5), { width: 100, height: 100 }, "at 150% the app is still the window, in percent of it")
  await page.close()
})
