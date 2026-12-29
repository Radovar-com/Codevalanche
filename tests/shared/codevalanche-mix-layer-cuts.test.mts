import type { Page } from "@playwright/test"
import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

const fixture = `
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { LayerPanel, useLayerTools } from "./app/studio/_components/video/LayerPanel.tsx"
import { layers, levelAt, makeLayer, place, room } from "./app/studio/_components/video/layerState.ts"
import { init } from "./lib/desktop/video/model.ts"
const words = Object.assign(key => key, { formatLocale: "en" })
const nothing = () => {}
const file = new File(["x"], "bed.wav")
function Desk({ start, time }) {
  const [h, change] = useState(start)
  const tools = useLayerTools({ h, time, l: words, disabled: false, seek: nothing, select: nothing, busy: nothing, ready: () => true, change })
  window.qa.stack = layers(h.present)
  return <LayerPanel tools={tools}/>
}
let root
window.qa = {
  open(time, media, levels = []) {
    root?.unmount()
    root = createRoot(document.getElementById("app"))
    const total = 10_000
    const a = { ...makeLayer(total, 0, ""), kind: "audio", sound: true, file, ...media }
    const list = levels.map(level => ({ ...makeLayer(total, 0, "A2"), kind: "level", target: a.id, ...level }))
    root.render(<Desk time={time} start={place(init(total, "youtube"), [...list, a], "Start")}/>)
  },
  volume: time => window.qa.stack.filter(a => a.sound && !a.muted && time >= a.start && time < a.start + a.length)
    .map(a => Math.round(a.gain * levelAt(window.qa.stack, a.id, time)) / 100),
  fits: () => window.qa.stack.every(a => a.length <= room(a)),
}
`
type Media = { start: number, length: number, limit: number, offset?: number, rate?: number, kind?: string }
type Level = { start: number, length: number, gain: number }
const open = async (page: Page, time: number, media: Media, levels: Level[] = []) => {
  await page.evaluate(([time, media, levels]) =>
    (window as unknown as { qa: { open: (...x: unknown[]) => void } }).qa.open(time, media, levels), [time, media, levels] as const)
  await page.getByTestId("mix-inspector").waitFor()
}
const volumes = (page: Page, times: number[]) => page.evaluate(`${JSON.stringify(times)}.map(window.qa.volume)`)

test("cutting a sound or taking it out of a video keeps its volume changes", chromeOnly, () => mixPage(fixture, async page => {
  const media = { start: 0, length: 8000, limit: 8000 }
  const levels = [{ start: 3000, length: 2000, gain: 40 }, { start: 6000, length: 1000, gain: 50 }, { start: 1000, length: 500, gain: 20 }]
  const times = [500, 1200, 3500, 4500, 5500, 6500, 7500]
  const expected = [[1], [.2], [.4], [.4], [1], [.5], [1]]
  await open(page, 4000, media, levels)
  await page.getByTestId("mix-layer-split").click()
  await page.waitForFunction("qa.stack.filter(a => a.kind === 'audio').length === 2")
  assert.deepEqual(await volumes(page, times), expected)
  assert.equal(await page.evaluate("qa.stack.filter(a => a.kind === 'level').length"), 4, "only a change across the cut is doubled")

  await open(page, 4000, { ...media, kind: "video" }, levels)
  await page.getByTestId("mix-extract").click()
  await page.waitForFunction("qa.stack.some(a => a.kind === 'audio')")
  assert.deepEqual(await volumes(page, times), expected)
}))

test("a sound at any speed can be cut anywhere, and its parts meet", chromeOnly, () => mixPage(fixture, async page => {
  for (const [rate, limit, length, cut] of [[150, 1500, 1000, 501], [175, 1750, 1000, 333], [90, 900, 1000, 70], [125, 1250, 1000, 966], [110, 1100, 1000, 505]]) {
    await open(page, cut, { start: 0, length, limit, rate })
    await page.getByTestId("mix-layer-split").click()
    await page.waitForFunction("qa.stack.length === 2 || document.querySelector('[role=alert]')")
    const label = rate + "% " + cut
    assert.equal(await page.getByRole("alert").count(), 0, label)
    const [left, right] = await page.evaluate("qa.stack") as { length: number, start: number, offset: number }[]
    assert.deepEqual([left.length, right.start, right.length], [cut, cut, length - cut], label)
    assert.ok(Math.abs(right.offset - cut * rate / 100) < 1, label)
    assert.equal(await page.evaluate("qa.fits()"), true, label)
  }
}))

test("a sound too short for a higher speed is refused with the right reason", chromeOnly, () => mixPage(fixture, async page => {
  await open(page, 0, { start: 0, length: 40, limit: 40 })
  await page.getByTestId("mix-speed").click()
  await page.getByRole("option", { name: "2×" }).click()
  assert.equal(await page.getByRole("alert").innerText(), "mix.workbench.invalidEdit")
}))
