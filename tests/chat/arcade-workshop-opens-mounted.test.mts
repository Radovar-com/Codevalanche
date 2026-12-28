import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

// The chat is already the right one when the request arrives, as after a press on the bar's own button.
const arcade = `
import { useState } from "react"
import { createRoot } from "react-dom/client"
import Arcade from "./components/arcade/Arcade.tsx"
const place = document.body.appendChild(document.createElement("section"))
place.id = "beside"
const here = JSON.stringify(["w", "c"])
const page = { active: false, presses: 0, show() {}, leave() {}, Frame: ({ children }) => children }
const dock = { target: place, claim: () => () => {} }
const action = { workshop: { conversation: here } }
window.arcadeClosed = 0
function Host() {
  const [open, setOpen] = useState(true)
  return open ? <Arcade profileKey="p" locale="en" page={page} action={action} workshopDock={dock} agentConversationId={here} agentReady
    onLaunchInAgent={() => false} onClose={() => { window.arcadeClosed++; setOpen(false) }}/> : null
}
createRoot(document.getElementById("app")).render(<Host/>)
`

test("the workshop opens beside the chat that is already on screen, and stays", chromeOnly, () => mixPage(arcade, async page => {
  const pane = page.locator('#beside [data-testid="arcade-pane"]')
  await pane.waitFor()
  await page.evaluate(() => new Promise<void>(done => { let frames = 20; const next = () => frames-- ? requestAnimationFrame(next) : done(); next() }))
  assert.equal(await pane.count(), 1)
  assert.equal(await page.evaluate("window.arcadeClosed"), 0)
}, []))

// Unfinished work says no to the conversation chosen for a new game. Its question waits under this page.
const refused = `
import { useState } from "react"
import { createRoot } from "react-dom/client"
import Arcade from "./components/arcade/Arcade.tsx"
const here = JSON.stringify(["w", "c"]), other = JSON.stringify(["w", "d"])
const qa = window.qa = { asked: [], opened: 0, sent: 0, closed: 0, allow: false }
const places = { list: () => [{ id: other, project: "Shop", conversation: "Other" }], newOnSubscription: async () => false, reveal: () => true,
  mayOpen: id => { qa.asked.push(id); return qa.allow }, open: () => { qa.opened++; return new Promise(() => {}) } }
const Frame = ({ children, action }) => <main>{action}{children}</main>
function Host() {
  const [active, setActive] = useState(true), [open, setOpen] = useState(true)
  qa.show = () => { setOpen(true); setActive(true) }
  const page = { active, presses: 1, show: () => setActive(true), leave: () => setActive(false), Frame }
  return open ? <Arcade profileKey="p" locale="en" page={page} places={places} libraryRequest={1} agentConversationId={here} agentReady
    onLaunchInAgent={() => { qa.sent++; return true }} onClose={() => { qa.closed++; setOpen(false) }}/> : null
}
createRoot(document.getElementById("app")).render(<Host/>)
`

test("a refused conversation closes Arcade, so the question under it can be answered, and sends nothing", chromeOnly, () => mixPage(refused, async page => {
  await page.getByTestId("arcade-create-game").click()
  await page.locator('[data-template="own"]').click()
  await page.getByTestId("arcade-idea").fill("A quiet island with three keys")
  await page.getByTestId("arcade-send").click()
  await page.locator("main").waitFor({ state: "detached" })
  assert.deepEqual(await page.evaluate("[qa.asked, qa.opened, qa.sent]"), [[JSON.stringify(["w", "d"])], 0, 0])
  await page.evaluate("qa.allow = true; qa.show()")
  // What was written is still there.
  await page.getByTestId("arcade-create-game").click()
  assert.equal(await page.getByTestId("arcade-idea").inputValue(), "A quiet island with three keys")
  await page.getByTestId("arcade-send").click()
  await page.waitForFunction("qa.opened === 1")
}, []))
