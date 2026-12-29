import type { Page } from "@playwright/test"
import type { Plugin } from "esbuild"
import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

// The real install coordinator, countdown and question. Only the desktop bridge is synthetic.
const fixture = `
import { createRoot } from "react-dom/client"
import { registerStudioMixProtection } from "./app/studio/_components/codevalancheStudioMixProtection.ts"
import { useCodevalancheDesktopUpdateInstallCoordinator } from "./app/studio/_components/useCodevalancheDesktopUpdateInstallCoordinator.ts"
const qa = window.qa = { launched: 0, results: [], work: null }
registerStudioMixProtection(() => qa.work)
qa.record = () => registerStudioMixProtection(() => "Recording")
function Notice() {
  const install = useCodevalancheDesktopUpdateInstallCoordinator({ enabled: true, status: "ready_to_install", latestVersion: "2" })
  qa.phase = install.snapshot.phase
  const run = automatic => void install.request("2", "install", automatic).then(r => qa.results.push([r.outcome, r.error ?? ""]))
  return <>{install.dialog}<button onClick={() => run(false)}>Install</button><button onClick={() => run(true)}>Automatic</button></>
}
createRoot(document.getElementById("app")).render(<Notice/>)
`
const bridge: Plugin = { name: "bridge", setup(build) {
  build.onLoad({ filter: /codevalancheDesktopStagedInstallClient\.ts$/ }, () => ({ loader: "ts", contents: `
    export const observeCodevalancheDesktopUpdateRestart = async version => ({ ok: true, observation: { activeTaskCount: 0, version, rollback: false } })
    export const installCodevalancheDesktopUpdateAndRestart = async () => { window.qa.launched++; return { ok: true } }
    export const openCodevalancheDesktopStagedInstaller = installCodevalancheDesktopUpdateAndRestart` }))
  build.onLoad({ filter: /useCodevalancheDesktopPowerActivity\.tsx?$/ }, () => ({ loader: "ts", contents: `
    export const publishCodevalancheDesktopPowerActivitySnapshotNow = async () => true` }))
} }
const updates = (run: (page: Page) => Promise<void>) => mixPage(fixture, async page => {
  await page.clock.install()
  await run(page)
}, [bridge])
const install = (page: Page) => page.getByRole("button", { name: "Install" }).click()
const results = (page: Page, count: number) => page.waitForFunction(`qa.results.length === ${count}`).then(() => page.evaluate("qa.results"))
async function countdown(page: Page) {
  await page.waitForFunction("qa.phase === 'countdown'")
  await page.clock.runFor(11_000)
}

test("installing an update asks about unsaved Mix work, and Not now keeps it", chromeOnly, () => updates(async page => {
  await page.evaluate("qa.work = 'Discard unsaved changes and close?'")
  await install(page)
  const question = page.getByTestId("studio-mix-quit")
  assert.match(await question.innerText(), /Restart to update\?[^]*Discard unsaved changes and close\?/)
  await page.getByRole("button", { name: "Not now" }).click()
  assert.deepEqual(await results(page, 1), [["cancelled", ""]])
  assert.equal(await question.count(), 0)
  await install(page)
  await page.getByRole("button", { name: "Restart now" }).click()
  await countdown(page)
  assert.deepEqual(await results(page, 2), [["cancelled", ""], ["launched", ""]])
  assert.equal(await page.evaluate("qa.launched"), 1)
}))

test("work begun after the answer stops the restart, and an automatic update waits quietly", chromeOnly, () => updates(async page => {
  await install(page)
  await page.waitForFunction("qa.phase === 'countdown'")
  await page.evaluate("qa.record()")
  await page.clock.runFor(11_000)
  assert.deepEqual(await results(page, 1), [["blocked", "update_activity_running"]])
  await page.getByRole("button", { name: "Automatic" }).click()
  assert.deepEqual(await results(page, 2), Array(2).fill(["blocked", "update_activity_running"]))
  assert.equal(await page.getByTestId("studio-mix-quit").count(), 0)
  assert.equal(await page.evaluate("qa.launched"), 0)
}))

test("without unsaved work an update installs as before", chromeOnly, () => updates(async page => {
  await install(page)
  await countdown(page)
  assert.deepEqual(await results(page, 1), [["launched", ""]])
}))
