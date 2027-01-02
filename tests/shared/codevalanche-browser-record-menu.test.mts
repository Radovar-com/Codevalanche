import test from "node:test"
import assert from "node:assert/strict"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"
import { requestCodevalancheStudioBrowserOpen, takeCodevalancheStudioBrowserOpenRequests } from "../../app/studio/_components/codevalancheStudioBrowserOpenRequest.ts"

const fixture = `
import React, { useState } from "react"
import { createRoot } from "react-dom/client"
import { CodevalancheStudioBrowserMoreMenu } from "./app/studio/_components/CodevalancheStudioBrowserPanelModel.tsx"
import BrowserRecording from "./app/studio/_components/CodevalancheStudioBrowserRecording.tsx"
import { browserPaneRecords } from "./app/studio/_components/video/recordingOffer.ts"
const nothing = () => {}
window.qa = { asked: [], refuse: false }
// Synthetic picture only: no picker, window or microphone is used.
Object.defineProperty(navigator, "mediaDevices", { value: {
  async getDisplayMedia() {
    qa.asked.push("window")
    if (qa.refuse) throw new DOMException("synthetic", "NotAllowedError")
    const canvas = document.createElement("canvas")
    canvas.width = 640; canvas.height = 360
    const draw = canvas.getContext("2d")
    let n = 0
    setInterval(() => { draw.fillStyle = "#1638eb"; draw.fillRect(0, 0, 640, 360); draw.fillStyle = "#fff"; draw.fillRect(++n % 600, 9, 40, 40) }, 40)
    draw.fillRect(0, 0, 640, 360)
    const stream = canvas.captureStream(25), [track] = stream.getTracks(), settings = track.getSettings.bind(track)
    track.getSettings = () => ({ ...settings(), displaySurface: "window" })
    qa.track = track
    return stream
  },
  async getUserMedia() { qa.asked.push("microphone"); throw Error("not chosen") },
} })
function Pane() {
  const [recording, setRecording] = useState("page")
  return <>
    <CodevalancheStudioBrowserMoreMenu canActOnActiveUrl onForceReload={nothing} onCopyLink={nothing} onOpenExternally={nothing}
      onNewTab={nothing} onRecordApp={browserPaneRecords() ? () => setRecording("recording") : undefined}/>
    {recording === "recording" && <BrowserRecording scope="test" onEditing={nothing} onClose={() => setRecording("page")}/>}
  </>
}
window.show = platform => {
  window.codevalancheDesktop = { enabled: true, platform }
  createRoot(document.getElementById("app")).render(<Pane/>)
}
`

test("Record my app is a menu row; its controls and microphone appear only when chosen", chromeOnly, () =>
  mixPage(fixture, async page => {
    await page.evaluate(() => (window as any).show("windows"))
    const strip = page.getByTestId("browser-record-app"), ui = (name: string) => page.getByTestId("record-" + name)
    const choose = async () => {
      await page.getByRole("button").first().click()
      await page.getByTestId("codevalanche-browser-menu-record-app").click()
      await ui("start").waitFor()
    }
    await page.getByRole("button").first().click()
    const row = page.getByTestId("codevalanche-browser-menu-record-app")
    assert.equal(await row.innerText(), "Record my app")
    assert.equal(await row.locator("svg").count(), 1, "the row has its icon")
    await page.keyboard.press("Escape")
    assert.equal(await strip.count(), 0, "nothing under the address until it is chosen")

    await choose()
    assert.equal(await ui("start").innerText(), "Start recording")
    assert.equal(await ui("mic").getAttribute("aria-pressed"), "false")
    await ui("close").click()
    assert.equal(await strip.count(), 0, "Cancel before starting puts the controls away")
    assert.deepEqual(await page.evaluate(() => (window as any).qa.asked), [], "choosing the row records nothing yet")

    await choose()
    await ui("start").click()
    await ui("stop").waitFor()
    assert.equal(await ui("status").isVisible(), true)
    await ui("cancel").click()
    await page.getByRole("button", { name: "Discard", exact: true }).click()
    await strip.waitFor({ state: "detached" })
    assert.equal(await page.evaluate(() => (window as any).qa.track.readyState), "ended")

    await page.evaluate(() => { (window as any).qa.refuse = true })
    await choose()
    await ui("start").click()
    await strip.getByRole("alert").waitFor()
    await ui("close").click()
    assert.equal(await strip.count(), 0, "an error can be put away too")
  }))

test("the menu offers no recording where the app cannot record a window", chromeOnly, () =>
  mixPage(fixture, async page => {
    await page.evaluate(() => (window as any).show("linux"))
    await page.getByRole("button").first().click()
    await page.getByRole("menuitem").first().waitFor()
    assert.equal(await page.getByTestId("codevalanche-browser-menu-record-app").count(), 0)
  }))

test("Record my app under an answer asks for the controls; an ordinary open does not", () => {
  const url = "http://127.0.0.1:3403/"
  requestCodevalancheStudioBrowserOpen({ url, source: "agent", record: true })
  requestCodevalancheStudioBrowserOpen({ url, source: "agent" })
  assert.deepEqual(takeCodevalancheStudioBrowserOpenRequests("w").map(request => request.record), [true, undefined])
})
