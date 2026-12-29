import type { Page } from "@playwright/test"
import type { Plugin } from "esbuild"
import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

const list = `
import { createRoot } from "react-dom/client"
import { RecentProjects } from "./app/studio/_components/video/RecentProjects.tsx"
import { withLayers } from "./app/studio/_components/video/layerProjects.ts"
const qa = window.qa = { opened: [], broken: true }
const item = { id: "11111111-1111-4111-8111-111111111111", name: "Holiday", revision: 1, updatedAt: 1, durationMs: 1000, size: 5 }
const factory = indexedDB.open.bind(indexedDB)
IDBFactory.prototype.open = (...x) => { if (qa.broken) throw new DOMException("closed", "UnknownError"); return factory(...x) }
const store = withLayers(JSON.stringify(["tenant", "user", "workspace", "C:/work", "conversation"]), { list: async () => [item] })
const words = Object.assign(key => key, { formatLocale: "en" })
createRoot(document.getElementById("app")).render(<RecentProjects store={store} l={words} onOpen={id => qa.opened.push(id)}/>)
`
test("simple movies stay listed and open when the list of layered ones cannot be read", chromeOnly, () => mixPage(list, async page => {
  const alert = page.getByRole("alert")
  await alert.waitFor()
  assert.match(await alert.innerText(), /mix\.recent\.readFailed/)
  await page.getByTestId("clip-recent").click()
  assert.deepEqual(await page.evaluate("qa.opened"), ["11111111-1111-4111-8111-111111111111"])
  await page.evaluate("qa.broken = false")
  await alert.getByRole("button").click()
  await alert.waitFor({ state: "detached" })
  assert.equal(await page.getByTestId("clip-recent").count(), 1)
}))

const editor = `
import { createRoot } from "react-dom/client"
import Editor from "./app/studio/_components/video/Editor.tsx"
import { projectStore } from "./app/studio/_components/video/storage.ts"
const root = createRoot(document.getElementById("app"))
const store = projectStore("captions")
window.qa = {
  open: () => root.render(<Editor locale="en" scope="captions" onClose={() => root.render(null)}/>),
  replace: () => root.render(null),
  saved: async () => (await Promise.all((await store.list()).map(p => store.open(p.id)))).map(p => (p.history.present.captions ?? []).map(c => c.text)),
}
`
const movie: Plugin = { name: "movie", setup(build) {
  build.onLoad({ filter: /video[\\/]media[\\/]analyze\.ts$/ }, () => ({ loader: "ts", contents: `
    export class ClipMediaError extends Error {}
    export const analyze = async () => ({ duration: 2, width: 640, height: 360, audio: "absent", pauses: [], thumbnails: [] })` }))
} }
async function write(page: Page, text: string) {
  await page.evaluate("qa.open()")
  await page.getByTestId("clip-files-input").setInputFiles({ name: "take.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
  await page.getByTestId("clip-tab-text").click()
  await page.getByTestId("clip-caption-text").fill(text)
}
const saved = (page: Page) => page.evaluate("qa.saved()")

test("Back keeps the caption being written", chromeOnly, () => mixPage(editor, async page => {
  await write(page, "Hello")
  await page.getByTestId("clip-back").click()
  await page.getByTestId("clip-recent").waitFor()
  assert.deepEqual(await saved(page), [["Hello"]])
}, [movie]))

test("Back and Close return to a caption that cannot be saved yet", chromeOnly, () => mixPage(editor, async page => {
  await write(page, "x".repeat(121))
  for (const button of [page.getByTestId("clip-back"), page.getByRole("button", { name: "Close", exact: true })]) {
    await button.click()
    await page.waitForFunction("document.activeElement.dataset.testid === 'clip-caption-text'")
    assert.equal(await page.getByTestId("clip-caption-text").inputValue(), "x".repeat(121))
  }
  await page.getByTestId("clip-caption-text").fill("Short")
  await page.getByTestId("clip-back").click()
  await page.getByTestId("clip-recent").waitFor()
  assert.deepEqual(await saved(page), [["Short"]])
}, [movie]))

test("a replaced page also keeps the caption being written", chromeOnly, () => mixPage(editor, async page => {
  await write(page, "Goodbye")
  await page.evaluate("qa.replace()")
  await page.waitForFunction("qa.saved().then(x => x.length)")
  assert.deepEqual(await saved(page), [["Goodbye"]])
}, [movie]))
