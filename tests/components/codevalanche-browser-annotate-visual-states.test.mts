import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { chromium, type Page } from "@playwright/test"

import { buildCodevalanchePreviewInspectorOverlayScript } from "../../lib/codevalanche/workspace/workspacePreviewInspector.ts"

// Bug 6 (owner, 5 Dec 2026): the pressed Annotate button was a white block
// with no visible glyph in dark mode, the hovered element had a grey ring
// around a teal ring, and the numbered markers had a thick black stroke.

const root = new URL("../../", import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), "utf8")
const KEY = "__codevalanchev2PreviewInspector"

type Rgba = [number, number, number, number]
function parseColor(value: string): Rgba {
  const srgb = value.match(/color\(srgb ([^)]+)\)/u)
  if (srgb) {
    const p = srgb[1].split(/[\s/]+/u).filter(Boolean).map(Number)
    return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] ?? 1]
  }
  const match = value.match(/rgba?\(([^)]+)\)/u)
  assert.ok(match, "a resolved colour: " + value)
  const parts = match[1].split(/[\s,/]+/u).filter(Boolean).map(Number)
  return [parts[0], parts[1], parts[2], parts[3] ?? 1]
}
function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3]
  return [0, 1, 2].map(i => top[i] * a + bottom[i] * (1 - a)).concat(1) as Rgba
}
function luminance([r, g, b]: Rgba) {
  const c = [r, g, b].map(v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 })
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
function contrast(a: Rgba, b: Rgba) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
/** Box-shadow layers as Chromium serialises them: "rgba(...) x y blur spread". */
function shadowLayers(value: string) {
  if (!value || value === "none") return []
  return value.split(/,(?![^(]*\))/u).map(layer => {
    const color = parseColor(layer)
    const lengths = layer.replace(/rgba?\([^)]*\)/u, "").trim().split(/\s+/u).map(parseFloat)
    return { color, x: lengths[0] ?? 0, y: lengths[1] ?? 0, blur: lengths[2] ?? 0, spread: lengths[3] ?? 0 }
  })
}

async function withPage(run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({ headless: true })
  try { await run(await browser.newPage({ viewport: { width: 480, height: 360 } })) } finally { await browser.close() }
}

test("the pressed Annotate button keeps a readable glyph in dark and light mode", async () => {
  const view = read("app/studio/_components/CodevalancheStudioBrowserPanelView.tsx")
  const active = view.match(/BROWSER_ACTIVE_CONTROL_CLASS = "([^"]+)"/u)?.[1]
  assert.ok(active, "the toolbar's pressed class")
  const bg = active.match(/bg-\[var\((--[\w-]+)\)\]/u)?.[1]
  const fg = active.match(/text-\[var\((--[\w-]+)\)\]/u)?.[1] ?? (/\btext-white\b/u.test(active) ? "white" : null)
  assert.ok(bg && fg, "the pressed state names a surface and a glyph colour: " + active)
  const css = read("app/globals.css") + read("app/styles/ui-tokens.css")
  await withPage(async (page) => {
    await page.setContent(`<style>${css}</style><div id="bar" style="background:var(--cv-bg);padding:8px"><button id="b" style="background:var(${bg});color:${fg === "white" ? "#fff" : `var(${fg})`}">A</button></div>`)
    for (const dark of [true, false]) {
      await page.evaluate(d => document.documentElement.classList.toggle("dark", d), dark)
      const [button, glyph, bar] = await page.evaluate(() => {
        const s = getComputedStyle(document.getElementById("b")!)
        return [s.backgroundColor, s.color, getComputedStyle(document.getElementById("bar")!).backgroundColor]
      })
      const surface = over(parseColor(button), parseColor(bar))
      const ratio = contrast(over(parseColor(glyph), surface), surface)
      assert.ok(ratio >= 3, `${dark ? "dark" : "light"} mode: the glyph has ${ratio.toFixed(2)}:1 on the pressed surface (needs 3:1)`)
    }
  })
})

test("the numeral remains legible in all three annotation states", async () => {
  await withPage(async (page) => {
    await page.setContent('<button id="target" style="margin:60px">Item</button>')
    await page.addScriptTag({ content: buildCodevalanchePreviewInspectorOverlayScript() })
    for (const state of ["ready", "working", "done"]) {
      const [ink, fill] = await page.evaluate(({ key, state }) => {
        const receive = (window as any).__codevalanchev2PreviewInspectorReceive
        receive({ [key]: true, type: "set_enabled", enabled: true, previewKey: "p" })
        receive({ [key]: true, type: "set_pins", pins: [{ id: "p1", selector: "#target", number: 1, state }] })
        const badge = document.querySelector('[data-codevalanchev2-preview-inspector-overlay="pin-badge"]')!
        const style = getComputedStyle(badge)
        return [style.color, style.backgroundColor]
      }, { key: KEY, state })
      const ratio = contrast(parseColor(ink), parseColor(fill))
      assert.ok(ratio >= 4.5, state + " numeral has contrast " + ratio.toFixed(2))
    }
  })
})

test("the annotate overlay draws one fine outline and markers without a black stroke", async () => {
  await withPage(async (page) => {
    await page.setContent(`<body style="margin:0;background:#fff"><button id="t" style="position:absolute;left:120px;top:120px;width:120px;height:48px">Pick me</button></body>`)
    await page.addScriptTag({ content: buildCodevalanchePreviewInspectorOverlayScript() })
    await page.evaluate((key) => {
      const receive = (window as any).__codevalanchev2PreviewInspectorReceive
      receive({ [key]: true, type: "set_enabled", enabled: true, previewKey: "p" })
      receive({ [key]: true, type: "set_pins", pins: [{ id: "pin-1", selector: "#t", number: 1 }] })
    }, KEY)
    await page.mouse.move(180, 144)
    await page.mouse.move(181, 145)
    const hover = page.locator('[data-codevalanchev2-preview-inspector-overlay="hover"]')
    await hover.waitFor({ state: "visible" })
    const hoverStyle = await hover.evaluate(n => { const s = getComputedStyle(n); return { shadow: s.boxShadow, width: parseFloat(s.borderTopWidth) } })
    assert.ok(hoverStyle.width > 0 && hoverStyle.width <= 1.5, "a fine stroke: " + hoverStyle.width + "px")
    assert.deepEqual(shadowLayers(hoverStyle.shadow).filter(l => l.spread > 0), [], "no ring around the hover stroke: " + hoverStyle.shadow)

    await page.mouse.down()
    await page.mouse.up()
    const selected = page.locator('[data-codevalanchev2-preview-inspector-overlay="selected"]')
    await selected.waitFor({ state: "visible" })
    const selectedRings = shadowLayers(await selected.evaluate(n => getComputedStyle(n).boxShadow))
      .filter(l => l.spread > 0 && l.spread < 100)
    assert.deepEqual(selectedRings, [], "the selection is one stroke too (the page scrim aside)")

    const badge = page.locator('[data-codevalanchev2-preview-inspector-overlay="pin-badge"]')
    await badge.waitFor({ state: "visible" })
    const badgeStyle = await badge.evaluate(n => { const s = getComputedStyle(n); return { shadow: s.boxShadow, border: parseFloat(s.borderTopWidth) } })
    assert.equal(badgeStyle.border, 0)
    const darkRings = shadowLayers(badgeStyle.shadow).filter(l => l.spread > 0 && l.color[3] > 0.3 && luminance(l.color) < 0.2)
    assert.deepEqual(darkRings, [], "no black stroke around the marker: " + badgeStyle.shadow)
    assert.ok(shadowLayers(badgeStyle.shadow).some(l => l.blur > 0), "a soft shadow keeps the marker apart from a white page")
  })
})
