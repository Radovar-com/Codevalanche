import assert from "node:assert/strict"
import test from "node:test"
import type { Page } from "@playwright/test"
import type { Plugin } from "esbuild"
import { chromeOnly, mixPage } from "../../../../tests/helpers/mixBrowser.mts"
import { prepareVideoQuit, registerVideoQuit } from "./quit.ts"

// Only the decoder is synthetic: the editor, its library, the notices and the answer to a close are the real ones.
const movie: Plugin = { name: "test-movie", setup(build) {
  build.onLoad({ filter: /video[\\/]media[\\/]analyze\.ts$/ }, () => ({ loader: "ts", contents: `
    export class ClipMediaError extends Error {}
    export const analyze = async () => ({ duration: 4, width: 640, height: 360, audio: "absent", pauses: [], thumbnails: [] })` }))
} }
const editor = `
import { createRoot } from "react-dom/client"
import Editor from "./app/studio/_components/video/Editor.tsx"
import { SonnerToastHost } from "./app/_components/SonnerToastHost.tsx"
import { prepareVideoQuit } from "./app/studio/_components/video/quit.ts"
import { saveDeparted } from "./app/studio/_components/video/departure.ts"
import { readStudioMixProtection } from "./app/studio/_components/codevalancheStudioMixProtection.ts"
import { projectStore } from "./app/studio/_components/video/storage.ts"
import { showCodevalancheStudioHomeBoard, useCodevalancheStudioHomeBoards } from "./app/studio/_components/codevalancheStudioHomeBoardsStore.ts"
const Board = () => <output data-testid="board">{useCodevalancheStudioHomeBoards().board ?? "none"}</output>
createRoot(document.getElementById("notices")).render(<><SonnerToastHost/><Board/></>)
const root = createRoot(document.getElementById("app"))
const scope = JSON.stringify(["test", "guest", "workspace", "root", "chat"])
window.qa = {
  quit: prepareVideoQuit, tries: 0, full: true, board: showCodevalancheStudioHomeBoard,
  leaveUnsaved: () => saveDeparted(async () => { qa.tries++; await new Promise(requestAnimationFrame); if (qa.full) throw new Error("quota") }, { risk: "unsaved", failed: "Not saved", retry: "Try again" }),
  open: () => root.render(<Editor locale="en" scope={scope} onClose={() => root.render(null)}/>),
  projects: async () => (await projectStore(scope).list()).length,
  elsewhere: async () => {
    const store = projectStore(scope)
    const [first] = await store.list()
    await store.save(await store.open(first.id))
  },
  safe: () => !readStudioMixProtection()?.text,
}
`
const take = { name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") }
const endless: Plugin = { name: "endless-export", setup(build) {
  build.onLoad({ filter: /video[\\/]offline\.ts$/ }, () => ({ loader: "ts", contents: `
    export const exportOffline = (_file, _url, _montage, _variant, _signal, progress) => new Promise((done, fail) => { (window.qa.jobs ??= []).push({ progress, done, fail }) })` }))
} }
const app = (run: (page: Page) => Promise<void>, ...plugins: Plugin[]) => () => mixPage(editor, run, [movie, ...plugins])

test("a montage left behind on a full disk is saved by the next close, once the disk has room", chromeOnly, app(async page => {
  await page.evaluate("qa.leaveUnsaved()")
  await page.getByText("Not saved").first().waitFor()
  await page.evaluate("qa.full = false")
  assert.equal(await page.evaluate("qa.quit()"), true)
  assert.equal(await page.evaluate("qa.safe()"), true)
}))

test("while the disk is still full, close tries again and then asks: the risk stays registered for the question", chromeOnly, app(async page => {
  await page.evaluate("qa.leaveUnsaved()")
  await page.getByText("Not saved").first().waitFor()
  assert.equal(await page.evaluate("qa.quit()"), true)
  assert.equal(await page.evaluate("qa.tries"), 2)
  assert.equal(await page.evaluate("qa.safe()"), false)
}))

test("a first failure met by the close itself keeps the app open", chromeOnly, app(async page => {
  assert.equal(await page.evaluate("qa.leaveUnsaved(); qa.quit()"), false)
  assert.equal(await page.evaluate("qa.safe()"), false)
}))

test("a project saved elsewhere meanwhile gets this state beside it, and the app can close", chromeOnly, app(async page => {
  const title = page.getByTestId("mix-title-input")
  await page.evaluate("qa.open()")
  await page.getByTestId("clip-files-input").setInputFiles(take)
  await page.getByTestId("clip-tab-layers").click()
  await page.getByTestId("mix-add-title").click()
  await title.fill("Here")
  await title.press("Enter")
  await page.getByTestId("clip-save").click()
  await page.waitForSelector('[data-testid=clip-save][data-unsaved=false]')
  await page.evaluate("qa.elsewhere()")
  await title.fill("Mine")
  assert.equal(await page.evaluate("qa.quit()"), true)
  assert.equal(await page.evaluate("qa.projects()"), 2)
}))

test("work under way in a montage already saved still holds the app", chromeOnly, app(async page => {
  await page.evaluate("qa.open()")
  await page.getByTestId("clip-files-input").setInputFiles(take)
  await page.getByTestId("clip-save").click()
  await page.waitForSelector('[data-testid=clip-save][data-unsaved=false]')
  await page.getByTestId("clip-export").click()
  await page.getByTestId("clip-render").click()
  assert.equal(await page.evaluate("qa.quit()"), false)
  await page.getByText("Something is still running in Video.").first().waitFor()
  // The encoder never answers: Cancel alone gives the editor and the app back.
  await page.getByTestId("clip-cancel-export").click()
  await page.getByTestId("clip-render").waitFor()
  assert.equal(await page.evaluate("qa.quit()"), true)
}, endless))

test("an export given up and answering late does not touch the one started after it", chromeOnly, app(async page => {
  await page.evaluate("qa.open()")
  await page.getByTestId("clip-files-input").setInputFiles(take)
  await page.getByTestId("clip-export").click()
  await page.getByTestId("clip-render").click()
  await page.waitForFunction("qa.jobs?.length === 1")
  await page.getByTestId("clip-cancel-export").click()
  await page.getByTestId("clip-render").click()
  await page.waitForFunction("qa.jobs.length === 2")
  await page.evaluate("qa.jobs[1].progress(1000); qa.jobs[0].progress(3000)")
  await page.getByText("25%").waitFor()
  await page.evaluate("qa.jobs[0].done(new Blob(['old'], { type: 'video/mp4' }))")
  await page.evaluate("new Promise(requestAnimationFrame)")
  assert.equal(await page.getByTestId("clip-cancel-export").isVisible(), true)
  assert.equal(await page.getByTestId("clip-download").count(), 0)
  assert.equal(await page.evaluate("qa.quit()"), false)
}, endless))

test("closing the app during Close waits for the save already running", chromeOnly, app(async page => {
  await page.evaluate("qa.open()")
  await page.getByTestId("clip-files-input").setInputFiles(take)
  await page.getByTestId("clip-tab-layers").click()
  await page.getByTestId("mix-add-title").click()
  await page.getByTestId("mix-title-input").fill("Keep this")
  assert.equal(await page.getByRole("button", { name: "Close", exact: true }).evaluate(button => {
    (button as HTMLButtonElement).click()
    return (window as unknown as { qa: { quit: () => Promise<boolean> } }).qa.quit()
  }), true)
  await page.locator("dialog.cvcut").waitFor({ state: "detached" })
  await page.evaluate("qa.open()")
  await page.getByTestId("clip-recent").click()
  await page.getByTestId("clip-tab-layers").click()
  assert.equal(await page.getByTestId("mix-title-input").inputValue(), "Keep this")
}))

test("an import still open keeps the app open, in front of any board, with the reason", chromeOnly, app(async page => {
  await page.evaluate("qa.open()")
  await page.getByTestId("clip-files-input").setInputFiles(take)
  await page.getByTestId("clip-tab-layers").click()
  await page.getByTestId("mix-add-title").click()
  await page.getByTestId("clip-append").waitFor()
  await page.getByTestId("clip-append-input").setInputFiles({ ...take, name: "second.mp4" })
  await page.waitForFunction("document.querySelector('.cvcut-stage')?.hidden")
  await page.evaluate("qa.board('projects')")
  assert.equal(await page.evaluate("qa.quit()"), false)
  await page.getByText("Something is still running in Video.").first().waitFor()
  assert.equal(await page.getByTestId("board").innerText(), "none")
}))

test("a full disk is named as such: nothing claims to be still running", chromeOnly, app(async page => {
  await page.evaluate("qa.open()")
  await page.getByTestId("clip-files-input").setInputFiles(take)
  await page.getByTestId("clip-tab-layers").click()
  await page.getByTestId("mix-add-title").click()
  await page.evaluate("IDBObjectStore.prototype.add = function () { throw Error('disk') }")
  assert.equal(await page.evaluate("qa.quit()"), false)
  await page.getByText("Could not save this project on this device.").first().waitFor()
  assert.equal(await page.getByText("Something is still running in Video.").count(), 0)
}))

test("a save that never answers gives the window back with a reason, and the next close can go", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let refused = 0, finish = (_saved: boolean) => {}
  const writing = new Promise<boolean>(resolve => { finish = resolve })
  t.after(registerVideoQuit(() => writing, () => { refused++ }))
  const first = prepareVideoQuit()
  await Promise.resolve()
  t.mock.timers.tick(30_000)
  assert.equal(await first, false)
  assert.equal(refused, 1)
  finish(true)
  assert.equal(await prepareVideoQuit(), true)
  assert.equal(refused, 1)
})
