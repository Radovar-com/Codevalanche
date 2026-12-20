import { chromium } from "@playwright/test"
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalanchePreviewInspectorScreenshotScript } from "../../lib/codevalanche/workspace/workspacePreviewInspectorScreenshot.ts"

test("the fallback crop keeps the outline aligned on a fixed button after a heading margin", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  for (const deviceScaleFactor of [1, 1.25, 1.5, 2]) {
    const page = await browser.newPage({ viewport: { width: 807, height: 891 }, deviceScaleFactor })
    await page.setContent('<!doctype html><body style="background:#eff6ff"><h2>Independent QA</h2><button style="position:fixed;right:6px;top:80px;padding:22px;background:#0f766e;color:white;font:18px Arial;border:0">PINE 5846</button>')
    const sample = await page.evaluate(async script => {
      const capture = new Function("OVERLAY_ATTRIBUTE", "clampNumber", "ACCENT", "ACCENT_RGB", "RING_RGB",
        script + ";return [prepareAnnotationScreenshot,renderAnnotationScreenshot]")(
        "data-overlay", (n: number, lo: number, hi: number) => Math.min(hi, Math.max(n, lo)), "#ff0000", "255,0,0", "0,0,0")
      const prepared = capture[0](document.querySelector("button")!.getBoundingClientRect())
      const image = new Image()
      image.src = await capture[1](prepared)
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = image.width
      canvas.height = image.height
      const ctx = canvas.getContext("2d")!
      ctx.drawImage(image, 0, 0)
      const pixel = (x: number, y: number) => [...ctx.getImageData(Math.round(x * image.width / prepared.cropWidth),
        Math.round(y * image.height / prepared.cropHeight), 1, 1).data]
      const { left, top, height } = prepared.mark
      return { top: pixel(6, 5), ring: pixel(left + 10, top), inside: pixel(left + 10, top + 6),
        below: pixel(left + 10, top + height + 6) }
    }, buildCodevalanchePreviewInspectorScreenshotScript())
    await page.close()
    t.diagnostic(JSON.stringify({ deviceScaleFactor, sample }))
    assert.deepEqual(sample.top, [239, 246, 255, 255])
    assert.ok(sample.ring[0] > 200 && sample.ring[1] < 40)
    assert.ok(sample.inside[0] < 90 && sample.inside[1] > 80)
    assert.deepEqual(sample.below, sample.top)
  }
})
