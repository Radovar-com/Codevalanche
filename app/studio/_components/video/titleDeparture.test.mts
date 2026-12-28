import assert from "node:assert/strict"
import test from "node:test"
import type { Plugin } from "esbuild"
import { chromeOnly, mixPage } from "../../../../tests/helpers/mixBrowser.mts"

// Only the decoder is synthetic. The editor, change history, page protection,
// project library and reopening from IndexedDB are the production components.
const movie: Plugin = { name: "test-movie", setup(build) {
  build.onLoad({ filter: /video[\\/]media[\\/]analyze\.ts$/ }, () => ({ loader: "ts", contents: `
    export class ClipMediaError extends Error {}
    export const analyze = async () => ({ duration: 4, width: 640, height: 360, audio: "absent", pauses: [], thumbnails: [] })` }))
} }

const editor = `
import { createRoot } from "react-dom/client"
import Editor from "./app/studio/_components/video/Editor.tsx"
import { prepareVideoQuit } from "./app/studio/_components/video/quit.ts"
import { saveDeparted } from "./app/studio/_components/video/departure.ts"
import { confirmStudioMixNavigation, readStudioMixProtection } from "./app/studio/_components/codevalancheStudioMixProtection.ts"
const root = createRoot(document.getElementById("app"))
const scope = JSON.stringify(["test", "guest", "workspace", "root", "chat"])
window.qa = {
  quit: prepareVideoQuit,
  transfer: () => saveDeparted(() => new Promise(resolve => { window.qa.finish = resolve }),
    { risk: "unsaved", failed: "failed", retry: "retry" }),
  closed: 0,
  open: () => root.render(<Editor key="old" locale="en" scope={scope} onClose={() => { window.qa.closed++; root.render(null) }}/>),
  next: () => root.render(<Editor key="next" locale="en" scope={JSON.stringify(["test", "guest", "workspace", "root", "other"])} onClose={() => root.render(null)}/>),
  leave: () => { if (confirmStudioMixNavigation()) root.render(null) },
  safe: () => !readStudioMixProtection()?.text
}
window.qa.open()
`

test("native quit waits for a previous page to acknowledge its write", chromeOnly, () =>
  mixPage(editor, async page => {
    await page.evaluate("qa.transfer(); qa.done = null; qa.quit().then(value => { qa.done = value }); void 0")
    assert.equal(await page.evaluate("qa.done"), null)
    await page.evaluate("qa.finish()")
    await page.waitForFunction("qa.done === true && qa.safe()")
  }, [movie]))

test("native quit waits for the focused title and keeps Undo if another quit question is cancelled", chromeOnly, () =>
  mixPage(editor, async page => {
    const id = (name: string) => page.getByTestId(name)
    await id("clip-files-input").setInputFiles({ name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
    await id("clip-tab-layers").click()
    await id("mix-add-title").click()
    const title = id("mix-title-input")
    await title.fill("Before")
    await title.press("Enter")
    await id("clip-save").click()
    await page.waitForSelector('[data-testid=clip-save][data-unsaved=false]')
    await title.fill("After")
    assert.equal(await page.evaluate("qa.quit()"), true)
    assert.equal(await page.evaluate("qa.safe()"), true)
    await id("clip-undo").click()
    assert.equal(await title.inputValue(), "Before")
    await id("clip-redo").click()
    assert.equal(await title.inputValue(), "After")
    await page.evaluate("qa.leave()")
    await page.locator("dialog.cvcut").waitFor({ state: "detached" })
    await page.evaluate("qa.open()")
    await id("clip-recent").click()
    await id("clip-tab-layers").click()
    assert.equal(await title.inputValue(), "After")
  }, [movie]))

test("an invalid caption or a failed write refuses quit, and a retry keeps the same draft", chromeOnly, () =>
  mixPage(editor, async page => {
    const id = (name: string) => page.getByTestId(name)
    await id("clip-files-input").setInputFiles({ name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
    await id("clip-tab-text").click()
    const text = id("clip-caption-text")
    await text.fill("x".repeat(121))
    assert.equal(await page.evaluate("qa.quit()"), false)
    assert.equal(await text.inputValue(), "x".repeat(121))
    await text.fill("Saved after retry")
    await page.evaluate("qa.add = IDBObjectStore.prototype.add; IDBObjectStore.prototype.add = function () { throw Error('disk') }")
    assert.equal(await page.evaluate("qa.quit()"), false)
    assert.equal(await page.evaluate("qa.safe()"), false)
    assert.equal(await text.inputValue(), "Saved after retry")
    await page.evaluate("IDBObjectStore.prototype.add = qa.add")
    assert.equal(await page.evaluate("qa.quit()"), true)
    assert.equal(await page.evaluate("qa.safe()"), true)
    await page.evaluate("qa.leave()")
    await page.locator("dialog.cvcut").waitFor({ state: "detached" })
    await page.evaluate("qa.open()")
    await id("clip-recent").click()
    await id("clip-tab-text").click()
    assert.equal(await text.inputValue(), "Saved after retry")
  }, [movie]))

test("returning to the saved frame by Undo still saves a new Redo branch on quit", chromeOnly, () =>
  mixPage(editor, async page => {
    const id = (name: string) => page.getByTestId(name)
    await id("clip-files-input").setInputFiles({ name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
    await id("clip-tab-layers").click()
    await id("mix-add-title").click()
    const title = id("mix-title-input")
    await title.fill("Original")
    await title.press("Enter")
    await id("clip-save").click()
    await page.waitForSelector('[data-testid=clip-save][data-unsaved=false]')
    await title.fill("New ending")
    await title.press("Enter")
    await id("clip-undo").click()
    assert.equal(await title.inputValue(), "Original")
    assert.equal(await page.evaluate("qa.quit()"), true)
    await page.evaluate("qa.leave()")
    await page.locator("dialog.cvcut").waitFor({ state: "detached" })
    await page.evaluate("qa.open()")
    await id("clip-recent").click()
    await id("clip-tab-layers").click()
    assert.equal(await id("clip-redo").isEnabled(), true)
    await id("clip-redo").click()
    assert.equal(await title.inputValue(), "New ending")
  }, [movie]))

test("page replacement and Escape keep the in-progress title as one undoable change", chromeOnly, () =>
  mixPage(editor, async page => {
    const id = (name: string) => page.getByTestId(name)
    const title = id("mix-title-input")
    async function reopen() {
      await page.locator("dialog.cvcut").waitFor({ state: "detached" })
      await page.waitForFunction("qa.safe()")
      await page.evaluate("qa.open()")
      await id("clip-recent").click()
      await id("clip-tab-layers").click()
      return title.inputValue()
    }
    await id("clip-files-input").setInputFiles({ name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
    await id("clip-tab-layers").click()
    await id("mix-add-title").click()
    await title.fill("First")
    await title.press("Enter")
    await title.fill("Second")
    await page.evaluate("qa.leave()")
    assert.equal(await reopen(), "Second")
    await title.fill("Third")
    assert.equal(await id("clip-save").getAttribute("data-unsaved"), "true")
    await page.keyboard.press("Escape")
    assert.equal(await reopen(), "Third")
    await id("clip-undo").click()
    assert.equal(await title.inputValue(), "Second")
    await id("clip-redo").click()
    assert.equal(await title.inputValue(), "Third")
  }, [movie]))

test("a page replacement during Close takes over one save without closing the next editor", chromeOnly, () =>
  mixPage(editor, async page => {
    const id = (name: string) => page.getByTestId(name)
    await id("clip-files-input").setInputFiles({ name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
    await id("clip-tab-layers").click()
    await id("mix-add-title").click()
    await id("mix-title-input").fill("Keep this")
    await id("mix-title-input").press("Enter")
    // Both actions happen before IndexedDB has a chance to finish the write.
    await page.getByRole("button", { name: "Close", exact: true }).evaluate(button => {
      if (!(button instanceof HTMLButtonElement)) throw new Error("close")
      const { qa } = window as Window & typeof globalThis & { qa: { next: () => void } }
      button.click()
      qa.next()
    })
    await id("clip-save").waitFor({ state: "detached" })
    await page.waitForFunction("qa.safe()")
    assert.equal(await page.evaluate("qa.closed"), 0)
    assert.equal(await id("clip-upload").isVisible(), true)
    assert.equal(await id("clip-recent").count(), 0)
    await page.evaluate("qa.open()")
    await id("clip-recent").click()
    await id("clip-tab-layers").click()
    assert.equal(await id("mix-title-input").inputValue(), "Keep this")
  }, [movie]))


test("quit keeps the focused layer title alongside a pending caption", chromeOnly, () =>
  mixPage(editor, async page => {
    const id = (name: string) => page.getByTestId(name)
    await id("clip-files-input").setInputFiles({ name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
    await id("clip-tab-layers").click()
    await id("mix-add-title").click()
    const title = id("mix-title-input")
    await title.fill("Before")
    await title.press("Enter")
    await id("clip-save").click()
    await page.waitForSelector('[data-testid=clip-save][data-unsaved=false]')
    await id("clip-tab-text").click()
    await id("clip-caption-text").fill("Valid caption")
    await id("clip-tab-layers").click()
    await title.fill("After")
    assert.equal(await page.evaluate("qa.quit()"), true)
    assert.equal(await page.evaluate("qa.quit()"), true)
    await page.evaluate("qa.leave()")
    await page.locator("dialog.cvcut").waitFor({ state: "detached" })
    await page.evaluate("qa.open()")
    await id("clip-recent").click()
    await id("clip-tab-layers").click()
    assert.equal(await title.inputValue(), "After")
    await id("clip-tab-text").click()
    assert.equal(await id("clip-caption-text").inputValue(), "Valid caption")
  }, [movie]))


for (const field of ["result-title", "result-post"]) {
  test("recording keeps the last unconfirmed " + field + " on quit and Escape", chromeOnly, () =>
    mixPage(editor.replace("window.qa.open()", `root.render(<Editor key="take" locale="en" scope={scope}
      onClose={() => root.render(null)} initialRecording={{file:new File(["movie"],"demo.mp4",{type:"video/mp4"}),
      microphone:false,clicks:[],title:"Initial"}}/>)`), async page => {
      const id = (name: string) => page.getByTestId(name)
      const input = id(field)
      await input.waitFor()
      assert.equal(await page.evaluate("qa.quit()"), true)
      for (const action of ["quit", "Escape"]) {
        await input.fill("After " + action)
        if (action === "quit") {
          assert.equal(await page.evaluate("qa.quit()"), true)
          assert.equal(await page.evaluate("qa.quit()"), true)
          await page.evaluate("qa.leave()")
        } else await page.keyboard.press("Escape")
        await page.locator("dialog.cvcut").waitFor({ state: "detached" })
        await page.waitForFunction("qa.safe()")
        await page.evaluate("qa.open()")
        await id("clip-recent").click()
        await id("clip-back").click()
        assert.equal(await input.inputValue(), "After " + action)
      }
    }, [movie]))
}


test("Escape and navigation keep the entire invalid caption until it can be saved", chromeOnly, () =>
  mixPage(editor, async page => {
    const id = (name: string) => page.getByTestId(name)
    await id("clip-files-input").setInputFiles({ name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
    await id("clip-tab-text").click()
    const field = id("clip-caption-text")
    const limit = "A".repeat(119) + "🌊"
    await field.fill("a")
    await field.fill(" ")
    await page.keyboard.press("Escape")
    await page.locator("dialog.cvcut").waitFor({ state: "detached" })
    await page.evaluate("qa.open()")
    await id("clip-files-input").setInputFiles({ name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
    await id("clip-tab-text").click()
    await field.fill(limit + "!")
    await page.keyboard.press("Escape")
    await page.evaluate("qa.leave()")
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await field.isVisible(), true)
    assert.equal(await field.inputValue(), limit + "!")
    assert.match(await page.getByRole("alert").innerText(), /Shorten the text to save it/)
    assert.equal(await page.evaluate("qa.quit()"), false)
    assert.equal(await field.inputValue(), limit + "!")
    await field.fill(limit)
    await page.keyboard.press("Escape")
    await page.locator("dialog.cvcut").waitFor({ state: "detached" })
    await page.evaluate("qa.open()")
    await id("clip-recent").first().click()
    await id("clip-tab-text").click()
    assert.equal(await field.inputValue(), limit)
  }, [movie]))

test("quit is not held by a new caption without words", chromeOnly, () =>
  mixPage(editor, async page => {
    const id = (name: string) => page.getByTestId(name)
    await id("clip-files-input").setInputFiles({ name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
    await id("clip-tab-text").click()
    await id("clip-caption-text").fill(" ")
    assert.equal(await page.evaluate("qa.quit()"), true)
  }, [movie]))
