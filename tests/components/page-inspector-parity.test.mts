import { chromium } from "@playwright/test"
import assert from "node:assert/strict"
import test from "node:test"
import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { buildCodevalanchePreviewInspectorOverlayScript as overlay } from "../../lib/codevalanche/workspace/workspacePreviewInspector.ts"

const directory = new URL("../../desktop/native/rust/codevalanche-workspace-preview/src/", import.meta.url)
const read = async (name: string) => (await readFile(new URL(name, directory), "utf8")).replace(/\r\n/gu, "\n")

// Mirror proxy.rs inclusion of the conserved JavaScript (no native binary in this test).
async function nativeAsset() {
  const diagnostics = (await read("diagnostic_runtime.cjs")).trimEnd().slice("module.exports = String.raw`".length, -2)
  const capture = await read("inspector_capture.js")
  const details = await read("inspector_details.js")
  const asset = (await read("inspector.js"))
    .replace("/* @preview-capture */", () => capture)
    .replace("/* @preview-details */", () => details)
    .replace("/* @preview-diagnostics-runtime */", () => `const installConsoleDiagnostics = (${diagnostics})(post, sanitizeText);`)
  assert.equal(asset.slice(asset.indexOf("\n") + 1).trimEnd(), overlay(), "the assembled script must match Studio")
  return asset
}

test("native preview and Studio agree on margin crop, picks, navigation, and refusals", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const results = []
  for (const [name, script] of [["studio", overlay()], ["native", await nativeAsset()]] as const) {
    const page = await browser.newPage({ viewport: { width: 950, height: 950 } })
    page.setDefaultTimeout(4500)
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    const origin = "http://127.0.0.1:4293"
    await page.route("**/*", route => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname === "/") return route.fulfill({
        contentType: "text/html", body: `<!doctype html>
        <script>window.framesSeen=[];addEventListener('message',e=>{if(e.source===frames[0])framesSeen.push(e.data)})</script>
        <iframe width="807" height="891" src="/first"></iframe>`})
      return route.fulfill({
        contentType: "text/html", body: `<!doctype html><meta charset="utf-8">
        <script>${name === "studio" ? "window.__codevalancheInspector={post:frame=>parent.framesSeen.push(frame)}" : ""}</script>
        <script>${script.replace(/<\/script/gi, "<\\/script")}</script>
        <body style="background:#eff6ff"><h2>Atelier</h2>
        <button id="buy" style="position:fixed;right:6px;top:80px;width:120px;height:48px;background:#0f766e;color:white;font:18px Arial;border:0">Test</button>
        <a href="/second">Pas</a><input value="SECRET">
        <script>window.actions=0;document.querySelector("button").onclick=()=>actions++</script>`})
    })
    await page.goto(origin + "/")
    const box = page.frameLocator("iframe")
    const frame = () => page.frames()[1]!
    const send = async (message: Record<string, unknown>) => {
      const data = { __codevalanchev2PreviewInspector: true, ...message }
      if (name === "studio") await frame().evaluate("window.__codevalanchev2PreviewInspectorReceive(" + JSON.stringify(data) + ")")
      else await page.evaluate(data => window.frames[0].postMessage(data, location.origin), data)
    }
    await send({ type: "set_enabled", enabled: true, previewKey: "one", screenshots: true })
    await box.locator("button").click()
    await page.waitForFunction("framesSeen.some(e=>e.type==='element_selected')")
    const pick = await page.evaluate("framesSeen.find(e=>e.type==='element_selected').evidence") as { selector: string; pickId: string; pageRoute: string }
    assert.equal(pick.selector, "#buy")
    assert.equal(await frame().evaluate("actions"), 0)
    const pin = { id: "one", selector: pick.selector, pickId: pick.pickId, route: pick.pageRoute }
    await send({ type: "capture_pins", requestId: "crop", pins: [pin] })
    await page.waitForFunction("framesSeen.some(e=>e.type==='pin_screenshots_done')")
    const data = await page.evaluate("framesSeen.find(e=>e.type==='pin_screenshot').dataUrl") as string
    assert.match(data.slice(0, 22), /^data:image\/png;base64,/)
    const sample = await page.evaluate(async data => {
      const image = new Image()
      image.src = data
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = image.width
      canvas.height = image.height
      const ctx = canvas.getContext("2d")!
      ctx.drawImage(image, 0, 0)
      const pixel = (top: number) => [...ctx.getImageData(image.width - 96, Math.round(top * 1.5), 1, 1).data]
      return { inside: pixel(86), below: pixel(134) }
    }, data)
    if (process.env.INSPECTOR_PROOF) await writeFile(process.env.INSPECTOR_PROOF + "/" + name + ".png", Buffer.from(data.split(",")[1], "base64"))
    // An existing pick is also out of bounds on another route, even in the same document.
    await frame().evaluate("history.pushState(null,'','/different')")
    await send({ type: "capture_pins", requestId: "route", pins: [pin] })
    await page.waitForFunction("framesSeen.some(e=>e.type==='pin_screenshots_done'&&e.requestId==='route')")
    await frame().evaluate("history.replaceState(null,'','/first')")
    await send({ type: "set_enabled", enabled: false })
    await box.locator("input").fill("PRIVATE")
    await box.locator("a").click()
    await page.waitForFunction("frames[0].location.pathname==='/second' && frames[0].document.readyState==='complete'")
    await box.locator("button").click()
    await send({ type: "capture_pins", requestId: "stale", pins: [pin, { ...pin, id: "stale", route: "/second" }] })
    await page.waitForFunction("framesSeen.some(e=>e.type==='pin_screenshots_done'&&e.requestId==='stale')")
    // Older annotations without pick IDs still work with an unambiguous selector.
    await send({ type: "capture_pins", requestId: "legacy", pins: [{ id: "legacy", selector: "#buy", route: "/second" }] })
    await page.waitForFunction("framesSeen.some(e=>e.type==='pin_screenshots_done'&&e.requestId==='legacy')")
    assert.equal(await page.evaluate("framesSeen.find(e=>e.type==='pin_screenshot'&&e.requestId==='legacy').dataUrl.startsWith('data:image/png;base64,')"), true)
    await box.locator("button").evaluate(el => el.after(el.cloneNode(true)))
    await send({ type: "capture_pins", requestId: "duplicates", pins: [{ id: "ambiguous", selector: "#buy", route: "/second" }] })
    await page.waitForFunction("framesSeen.some(e=>e.type==='pin_screenshots_done'&&e.requestId==='duplicates')")
    const refused = await page.evaluate("framesSeen.filter(e=>e.type==='pin_screenshot'&&!['crop','legacy'].includes(e.requestId)).map(e=>e.dataUrl===null)")
    assert.equal(await frame().evaluate("actions"), 1)
    assert.deepEqual(errors, [])
    const png = createHash("sha256").update(Buffer.from(data.split(",")[1], "base64")).digest("hex")
    results.push({ sample, refused, png })
    t.diagnostic(JSON.stringify({ name, sample, refused, png }))
    await page.close()
  }
  assert.deepEqual(results[0], results[1])
  assert.deepEqual(results[0].refused, [true, true, true, true])
  assert.ok(results[0].sample.inside[0] < 90)
  assert.deepEqual(results[0].sample.below, [239, 246, 255, 255])
})
