import type { Locator, Page } from "@playwright/test"
import type { Plugin } from "esbuild"
import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

const fixture = `
import { createRoot } from "react-dom/client"
import { AudioDesk } from "./app/studio/_components/video/audio/AudioDesk.tsx"
import { Timeline } from "./app/studio/_components/video/Timeline.tsx"
import Editor from "./app/studio/_components/video/Editor.tsx"
import { apply, init } from "./lib/desktop/video/model.ts"
const words = Object.assign(key => key, { formatLocale: "en" }), none = () => {}
const root = createRoot(document.getElementById("app"))
const cut = apply(init(2000, "youtube"), [{ type: "split", id: "s0", atMs: 1000 }], "cut").present
window.qa = {
  sound: file => root.render(<AudioDesk key={file.name} l={words} file={file} onBack={none} dirty={{ current: false }}/>),
  timeline: () => root.render(<Timeline l={words} m={cut} time={0} info={{ thumbnails: [], pauses: [] }} seek={none} move={none} marker={0} highlights={[]} disabled={false}/>),
  editor: () => root.render(<Editor locale="en" scope="arrows" onClose={none}/>),
}
`
const movie: Plugin = { name: "movie", setup(build) {
  build.onLoad({ filter: /video[\\/]media[\\/]analyze\.ts$/ }, () => ({ loader: "ts", contents: `
    export class ClipMediaError extends Error {}
    export const analyze = async () => ({ duration: 2, width: 640, height: 360, audio: "absent", pauses: [], thumbnails: [] })` }))
} }
// The fixture has no stylesheet: the Tailwind rule behind `turns`, and rows laid out as in the editor.
const styles = '[dir="rtl"] .rtl\\:-scale-x-100 { scale: -1 1 } .cvcut-row, .cvcut-move { display: flex } svg { width: 16px }'
const turned = (button: Locator) => button.locator("svg").evaluate(e => getComputedStyle(e).scale === "-1 1")

/** A one second mono tone, or bytes that no decoder can read. */
const sound = (page: Page, readable: boolean) => page.evaluate(readable => {
  const rate = 8000, view = new DataView(new ArrayBuffer(44 + rate * 2)), text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)))
  text(0, "RIFF"); view.setUint32(4, 36 + rate * 2, true); text(8, "WAVEfmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, "data"); view.setUint32(40, rate * 2, true)
  for (let i = 0; i < rate; i++) view.setInt16(44 + i * 2, Math.sin(i / 3) * 9000, true)
  const file = new File([readable ? view.buffer : "no sound"], readable ? "tone.wav" : "broken.wav", { type: "audio/wav" });
  (window as unknown as { qa: { sound: (file: File) => void } }).qa.sound(file)
}, readable)

for (const direction of ["ltr", "rtl"] as const) test(`Back follows the ${direction} reading direction, the time arrows never do`, chromeOnly, () => mixPage(fixture, async page => {
  await page.addStyleTag({ content: styles })
  await page.evaluate(direction => { document.documentElement.dir = direction }, direction)
  const back = page.getByRole("button", { name: "mix.workbench.back" }), rtl = direction === "rtl"
  const timeArrows = async () => {
    const left = page.getByRole("button", { name: "mix.timeline.moveLeft" }), right = page.getByRole("button", { name: "mix.timeline.moveRight" })
    await left.waitFor()
    assert.deepEqual([await turned(left), await turned(right)], [false, false])
    assert.ok((await left.boundingBox())!.x < (await right.boundingBox())!.x, "earlier stays on the left")
  }

  await sound(page, false)
  await page.getByRole("alert").waitFor()
  assert.equal(await turned(back), rtl)

  await sound(page, true)
  await timeArrows()
  assert.equal(await turned(back), rtl)

  await page.evaluate("qa.timeline()")
  await timeArrows()

  await page.evaluate("qa.editor()")
  await page.getByTestId("clip-files-input").setInputFiles({ name: "take.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
  await page.getByTestId("clip-back").waitFor()
  assert.equal(await turned(page.getByTestId("clip-back")), rtl)
}, [movie]))
