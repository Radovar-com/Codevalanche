import type { Page } from "@playwright/test"
import type { Plugin } from "esbuild"
import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

// The real editor shell and the real notices. Only reading a movie and the montage desk are synthetic:
// they decide when a recording opens and when a save ends.
const fixture = `
import React from "react"
import { createRoot } from "react-dom/client"
import Editor from "./app/studio/_components/video/Editor.tsx"
import { SonnerToastHost } from "./app/_components/SonnerToastHost.tsx"
import { confirmStudioMixNavigation, readStudioMixProtection } from "./app/studio/_components/codevalancheStudioMixProtection.ts"
const qa = window.qa = { saves: 0, end: null,
  leave: () => confirmStudioMixNavigation(), risk: () => readStudioMixProtection()?.text ?? "",
  consent: () => { const seen = readStudioMixProtection(); return () => seen.current() },
  closing: () => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented } }
createRoot(document.getElementById("notices")).render(<SonnerToastHost/>)
const root = createRoot(document.getElementById("app"))
qa.open = () => root.render(<Editor locale="en" scope="departure" onClose={() => root.render(null)}
  initialRecording={{ file: new File(["movie"], "take.mp4", { type: "video/mp4" }), microphone: false, clicks: [], title: "Take" }}/>)
qa.replace = () => root.render(null)
`
const synthetic: Plugin = { name: "synthetic", setup(build) {
  build.onLoad({ filter: /video[\\/]media[\\/]analyze\.ts$/ }, () => ({ loader: "ts", contents: `
    export class ClipMediaError extends Error {}
    export async function analyze() {
      if (window.qa.broken) throw new ClipMediaError("unreadable")
      return { duration: 2, width: 640, height: 360, audio: "absent", pauses: [], thumbnails: [] }
    }` }))
  build.onLoad({ filter: /video[\\/]Workbench\.tsx$/ }, () => ({ loader: "tsx", contents: `
    import { useLayoutEffect } from "react"
    export function Workbench({ clip, dirty }) {
      useLayoutEffect(() => {
        dirty.current = true
        clip.keep.current = () => new Promise((ok, no) => { window.qa.saves++; window.qa.end = good => good ? ok() : no(Error("disk")) })
      })
      return <p data-testid="desk">montage</p>
    }` }))
} }
const discardRecording = "This recording only exists here. Download it from Export to keep it. Close without downloading?"
type Lab = { saves: number, end: (good: boolean) => void, broken: boolean, open: () => void, replace: () => void,
  leave: () => boolean, risk: () => string, closing: () => boolean, consent: () => () => boolean }
const call = <K extends "leave" | "risk" | "closing">(page: Page, name: K) =>
  page.evaluate(name => (window as unknown as { qa: Lab }).qa[name](), name) as Promise<ReturnType<Lab[K]>>

const studio = (run: (page: Page) => Promise<void>) => mixPage(fixture, run, [synthetic])

test("a recording that could not be opened holds the page and asks before it is thrown away", chromeOnly, () => studio(async page => {
  await page.evaluate("qa.broken = true; qa.open()")
  await page.getByRole("link", { name: "Download the recording" }).waitFor()
  assert.equal(await call(page, "leave"), false)
  const question = page.getByTestId("clip-question")
  assert.equal(await question.locator("p").innerText(), discardRecording)
  await page.getByTestId("clip-question-stay").click()
  assert.equal(await page.getByRole("link", { name: "Download the recording" }).isVisible(), true)
  assert.equal(await call(page, "leave"), false)
  await page.getByTestId("clip-question-discard").click()
  assert.equal(await call(page, "leave"), true)
}))

test("a recording thrown away on purpose is not offered again", chromeOnly, () => studio(async page => {
  await page.evaluate("qa.broken = true; qa.open()")
  await page.getByRole("link", { name: "Download the recording" }).waitFor()
  await page.getByRole("button", { name: "Close", exact: true }).click()
  await page.getByTestId("clip-question-discard").click()
  await page.getByRole("dialog").waitFor({ state: "detached" })
  assert.equal(await page.getByRole("button", { name: "Download the recording" }).count(), 0)
  assert.equal(await call(page, "risk"), "")
  assert.equal(await call(page, "closing"), false)
}))

test("a montage whose page goes away is protected until its save ends, and a failed save can be tried again", chromeOnly, () => studio(async page => {
  const notice = page.getByText("Could not save this project on this device.")
  await page.clock.install()
  await page.evaluate("qa.open()")
  await page.getByTestId("desk").waitFor()
  await page.evaluate("qa.approved = qa.consent(); qa.replace()")
  await page.getByTestId("desk").waitFor({ state: "detached" })
  assert.equal(await page.evaluate("qa.saves"), 1)
  assert.equal(await call(page, "risk"), "Discard unsaved changes and close?")
  assert.equal(await call(page, "closing"), true)
  assert.equal(await call(page, "leave"), true)
  assert.equal(await page.evaluate("qa.approved()"), true, "the save must not cancel the change of page")
  await page.evaluate("qa.end(false)")
  await notice.waitFor()
  await page.clock.fastForward(60_000)
  assert.equal(await notice.isVisible(), true, "the notice waits for an answer")
  assert.equal(await call(page, "closing"), true)
  await page.getByRole("button", { name: "Retry" }).click()
  await page.waitForFunction("qa.saves === 2")
  assert.equal(await call(page, "closing"), true)
  await page.evaluate("qa.end(true)")
  await page.waitForFunction("qa.risk() === ''")
  assert.equal(await call(page, "closing"), false)
  await notice.waitFor({ state: "detached" })
}))

test("a recording that never opened can still be downloaded after its page was replaced", chromeOnly, () => studio(async page => {
  await page.evaluate("qa.broken = true; qa.open()")
  await page.getByRole("link", { name: "Download the recording" }).waitFor()
  await page.evaluate("qa.replace()")
  await page.getByRole("button", { name: "Download the recording" }).waitFor()
  assert.equal(await call(page, "risk"), discardRecording)
  const download = page.waitForEvent("download")
  await page.getByRole("button", { name: "Download the recording" }).click()
  assert.equal((await download).suggestedFilename(), "Codevalanche-demo.mp4")
  assert.equal(await call(page, "risk"), "")
}))
