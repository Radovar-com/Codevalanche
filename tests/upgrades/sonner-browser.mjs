import assert from "node:assert/strict"
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { chromium } from "@playwright/test"

const [bundlePath, evidenceDir] = process.argv.slice(2)
assert.ok(bundlePath && evidenceDir, "usage: node tests/upgrades/sonner-browser.mjs bundle.js evidence-directory")
await mkdir(evidenceDir, { recursive: true })
const cssDir = ".next/static/chunks"
const styles = await Promise.all((await readdir(cssDir)).filter(file => file.endsWith(".css")).map(file => readFile(path.join(cssDir, file), "utf8")))
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true, args: ["--no-sandbox"] })
try {
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: theme })
    await page.setContent(`<html class="${theme}"><head></head><body><main data-studio-toast-bounds style="margin-left:280px;width:700px;height:700px"></main><div id="root"></div></body></html>`)
    for (const css of styles) await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: await readFile(bundlePath, "utf8") })
    await page.waitForFunction(() => typeof window.showStudioFeedbackToast === "function")
    await page.evaluate(() => {
      window.actionCount = 0
      window.showStudioFeedbackToast({ kind: "success", message: "Changes saved. Your conversation is ready.", action: { label: "Undo", onClick: () => { window.actionCount++ } } })
    })
    const toast = page.locator("[data-sonner-toast]")
    await toast.waitFor({ state: "visible" })
    await page.waitForTimeout(400)
    const box = await toast.boundingBox()
    assert.ok(box.x >= 294 && box.x + box.width <= 966, JSON.stringify(box))
    assert.equal(Math.round(box.y + box.height), 768, "desktop toast keeps the Sonner 1 bottom offset of 32px")
    assert.equal(await toast.getAttribute("data-type"), "success")
    const metrics = await toast.evaluate(el => Object.fromEntries(["toast", "[data-title]", "[data-content]", "[data-icon]", "[data-button]"].map(selector => { const node = selector === "toast" ? el : el.querySelector(selector); const c = getComputedStyle(node); const r = node.getBoundingClientRect(); return [selector, { className: node.className, fontSize: c.fontSize, fontWeight: c.fontWeight, lineHeight: c.lineHeight, display: c.display, flex: c.flex, gap: c.gap, margin: c.margin, padding: c.padding, width: r.width, height: r.height }] })))
    if (process.env.SONNER_REFERENCE_METRICS_DIR) {
      const baseline = JSON.parse(await readFile(path.join(process.env.SONNER_REFERENCE_METRICS_DIR, `${theme}-metrics.json`), "utf8"))
      for (const [selector, styles] of Object.entries(metrics)) {
        const { className: _before, ...before } = baseline[selector]
        const { className: _after, ...after } = styles
        assert.deepEqual(after, before, `${theme} ${selector} keeps Sonner 1 geometry and typography`)
      }
    }
    await writeFile(path.join(evidenceDir, `${theme}-metrics.json`), JSON.stringify(metrics, null, 2) + "\n")
    await page.screenshot({ path: path.join(evidenceDir, `${theme}-success.png`) })
    await page.getByRole("button", { name: "Undo", exact: true }).click()
    assert.equal(await page.evaluate(() => window.actionCount), 1)
    await toast.waitFor({ state: "detached" })
    await page.evaluate(() => window.showStudioFeedbackToast({ kind: "error", message: "Could not save changes. Please retry your request." }))
    await toast.waitFor({ state: "visible" })
    await page.waitForTimeout(400)
    assert.equal(await toast.getAttribute("data-type"), "error")
    await page.screenshot({ path: path.join(evidenceDir, `${theme}-error.png`) })
    await page.mouse.move(0, 0)
    await page.waitForTimeout(3500)
    assert.equal(await toast.count(), 1, "the 4500ms notice is still present before its timeout")
    await toast.waitFor({ state: "detached", timeout: 2500 })
    await page.evaluate(() => window.showStudioFeedbackToast({ kind: "success", message: "Follow-up queued", presentation: "announcement" }))
    await page.getByRole("status").filter({ hasText: "Follow-up queued" }).waitFor({ state: "attached" })
    assert.equal(await toast.count(), 0, "announcement has no visible toast")
    await page.close()
  }
  console.log("PASS: real SonnerToastHost, light/dark, success/error, action once, 4500ms dismissal, announcement, column bounds")
} finally { await browser.close() }
