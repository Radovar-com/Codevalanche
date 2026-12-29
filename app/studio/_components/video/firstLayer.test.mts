import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../../../../tests/helpers/mixBrowser.mts"

// Real footage, encoded here, in the real editor: a title carries no file of its own.
const editor = `
import { createRoot } from "react-dom/client"
import Editor from "./app/studio/_components/video/Editor.tsx"
import { encodeMovie } from "./app/studio/_components/video/encode.ts"
import { Monitor } from "./app/studio/_components/video/Monitor.tsx"
import { makeLayer } from "./app/studio/_components/video/layerState.ts"
import { init } from "./lib/desktop/video/model.ts"
import { openSequence } from "./app/studio/_components/video/media/sequence.ts"
const scope = JSON.stringify(["test", "guest", "workspace", "root", "chat"])
const box = new OffscreenCanvas(270, 480).getContext("2d", { willReadFrequently: true })
// The footage is plain blue: white can only come from a title.
const white = picture => {
  if (!picture) return -1
  box.drawImage(picture, 0, 0, 270, 480)
  const { data } = box.getImageData(0, 0, 270, 480)
  let n = 0
  for (let i = 0; i < data.length; i += 4) if (data[i] > 200 && data[i + 1] > 200 && data[i + 2] > 200) n++
  return n
}
// The assistant's proposal is shown over a montage that has no layers yet.
const proposal = async file => {
  const m = init(2000, "tiktok").present, v = m.variants[0], url = URL.createObjectURL(file), none = () => {}
  createRoot(document.getElementById("notices")).render(<Monitor l={k => k} file={file} url={url} m={m} variants={[v]} current={v}
    time={500} seek={none} playing={false} play={none} disabled={false}
    display={[{ ...makeLayer(2000, 0, "ALPHA"), scale: 100 }]} reference={[]}/>)
}
const footage = () => encodeMovie({ ms: 2000, width: 1080, height: 1920, signal: AbortSignal.timeout(30000), progress() {},
  paint(canvas) { const ctx = canvas.getContext("2d"); ctx.fillStyle = "blue"; ctx.fillRect(0, 0, canvas.width, canvas.height) } })
window.qa = {
  white: (at = ".cvcut") => white(document.querySelector(at + " .cvcut-monitor canvas")),
  blue: () => { if (window.qa.white() < 0) return false; const [r, , b] = box.getImageData(4, 4, 1, 1).data; return b > 180 && r < 60 },
  movie: () => footage().then(b => b.arrayBuffer()).then(b => Array.from(new Uint8Array(b))),
  show: async () => proposal(new File([await footage()], "blue.mp4", { type: "video/mp4" })),
  exported: async url => {
    const input = await openSequence(new File([await (await fetch(url)).blob()], "out.mp4", { type: "video/mp4" }), AbortSignal.timeout(30000))
    try { return white(await input.frameAt(500)) } finally { input.close() }
  },
}
createRoot(document.getElementById("app")).render(<Editor locale="en" scope={scope} onClose={() => {}}/>)
`

test("a title is drawn and exported when no layer has a file", chromeOnly, () =>
  mixPage(editor, async page => {
    const id = (name: string) => page.getByTestId(name)
    const movie = Buffer.from(await page.evaluate("qa.movie()") as number[])
    await id("clip-files-input").setInputFiles({ name: "blue.mp4", mimeType: "video/mp4", buffer: movie })
    await id("clip-tab-layers").click()
    await page.waitForFunction("qa.blue()")
    assert.equal(await page.evaluate("qa.white()"), 0)
    await id("mix-add-title").click()
    await id("mix-title-input").fill("TITLE")
    await id("mix-title-input").press("Enter")
    await page.waitForFunction("qa.white() > 20")

    await id("clip-export").click()
    await id("clip-render").click()
    const link = id("clip-download")
    await link.waitFor({ timeout: 60_000 })
    assert.ok(await page.evaluate(url => (window as unknown as { qa: { exported(url: string): Promise<number> } })
      .qa.exported(url), await link.getAttribute("href") ?? "") > 20)
  }))

test("removing the last title clears it, and the next one is drawn", chromeOnly, () =>
  mixPage(editor, async page => {
    const id = (name: string) => page.getByTestId(name)
    const movie = Buffer.from(await page.evaluate("qa.movie()") as number[])
    await id("clip-files-input").setInputFiles({ name: "blue.mp4", mimeType: "video/mp4", buffer: movie })
    await id("clip-tab-layers").click()
    await page.waitForFunction("qa.blue()")
    for (let round = 0; round < 2; round++) {
      await id("mix-add-title").click()
      await page.waitForFunction("qa.white() > 20")
      await id("mix-delete").click()
      await page.waitForFunction("qa.white() === 0 && qa.blue()")
    }
    await id("clip-undo").click()
    await page.waitForFunction("qa.white() > 20")
  }))

test("a proposed first title is drawn before it is accepted", chromeOnly, () =>
  mixPage(editor, async page => {
    await page.evaluate("qa.show()")
    await page.waitForFunction("qa.white('#notices') > 20")
  }))
