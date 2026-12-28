import type { Page } from "@playwright/test"
import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

const NEW = JSON.stringify(["w", "new"])
// The real Arcade, the real link to the chat and the real slot in its composer. The chat itself is played here.
const fixture = `
import { useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import Arcade from "./components/arcade/Arcade.tsx"
import { useArcadeAgent } from "./app/studio/_components/CodevalancheArcadeAgent.tsx"
import { CodevalancheArcadeComposerSlot } from "./app/studio/_components/CodevalancheArcadeComposerSlot.tsx"
import { setCodevalancheStudioAgentCopyScope } from "./app/studio/_components/codevalancheStudioAgentCopyScope.ts"
const beside = document.body.appendChild(document.createElement("section"))
const dock = { target: beside, claim: () => () => {} }
const Frame = ({ children, action }) => <main>{action}{children}</main>
const editor = { current: null }, form = { current: null }
const qa = window.qa = { asked: 0, sent: [] }
const generateGame = async request => {
  if (!request.isCurrent()) return "refused"
  qa.sent.push(JSON.stringify([request.workspaceId, request.conversationId]))
  return "accepted"
}
function Chat({ id, able, status }) {
  setCodevalancheStudioAgentCopyScope("w", id)
  const input = { arcadeCurrent: () => true, selectedWorkspace: { id: "w" }, conversationId: id, chatInputRef: editor, agentPrompt: "",
    composerReferences: [], pendingAttachments: [], queuedPrompts: [], onRunAgentLoop: { generateGame }, chatModelsStatus: status, orderedChatModelOptions: [] }
  const submitActions = { canSubmitComposerPrompt: () => { qa.asked++; return able }, buildFastModeSubmission: () => null }
  return <CodevalancheArcadeComposerSlot key={id} enabled input={input} form={form} submitActions={submitActions} projectContext={{ additionalFolderPaths: [] }} busy={false}/>
}
function Bridge({ page, places }) {
  return <Arcade {...useArcadeAgent()} profileKey="p" locale="en" page={page} places={places} workshopDock={dock} onClose={() => {}}/>
}
function Window() {
  const [board, show] = useState(true), [chat, set] = useState({ id: "c", able: true, status: "live" }), [open, visit] = useState(true)
  Object.assign(qa, { set, visit })
  const places = useMemo(() => ({ list: () => [{ id: "new-one", project: "Shop", conversation: "New conversation" }], newOnSubscription: async () => false, mayOpen: () => true, reveal: () => true,
    open: async () => { set({ id: "new", able: false, status: "loading" }); show(false); return ${JSON.stringify(NEW)} } }), [])
  const page = useMemo(() => ({ active: board, presses: 0, show: () => show(true), leave: () => show(false), Frame }), [board])
  return <><Chat {...chat}/>{open && <Bridge page={page} places={places}/>}</>
}
qa.start = () => createRoot(document.getElementById("app")).render(<Window/>)
`
const send = (run: (page: Page) => Promise<void>) => () => mixPage(fixture, async page => {
  await page.clock.install()
  await page.evaluate("qa.start()")
  await page.getByTestId("arcade-create-game").click()
  await page.locator('[data-template="own"]').click()
  await page.getByTestId("arcade-idea").fill("A quiet island with three keys")
  await page.getByTestId("arcade-send").click()
  await run(page)
}, [])
const chat = (page: Page, id: string, able: boolean, status = "live") => page.evaluate(`qa.set(${JSON.stringify({ id, able, status })})`)
const sent = (page: Page) => page.evaluate("qa.sent")

test("one press is enough: the message waits for the new conversation's model and leaves once", chromeOnly, send(async page => {
  await page.getByTestId("arcade-making").waitFor()
  await page.clock.runFor(4_000)
  assert.deepEqual(await sent(page), [])
  assert.equal(await page.getByRole("alert").count(), 0)
  await chat(page, "new", true)
  await page.waitForFunction("qa.sent.length > 0")
  // The list of models is read again later. The message has already left.
  await chat(page, "new", false, "loading")
  await page.clock.runFor(2_000)
  await chat(page, "new", true)
  await page.clock.runFor(40_000)
  assert.deepEqual(await sent(page), [NEW])
  assert.equal(await page.getByRole("alert").count(), 0)
}))

test("a waiting message never goes to another conversation, or after Arcade is gone", chromeOnly, send(async page => {
  await page.getByTestId("arcade-making").waitFor()
  await chat(page, "c", true)
  await page.clock.runFor(4_000)
  assert.deepEqual(await sent(page), [])
  await page.evaluate("qa.visit(false)")
  await chat(page, "new", true)
  await page.clock.runFor(4_000)
  await page.evaluate("qa.visit(true)")
  await page.clock.runFor(40_000)
  assert.deepEqual(await sent(page), [])
}))

test("a conversation that never becomes ready gives the choices back and sends nothing late", chromeOnly, send(async page => {
  await page.getByTestId("arcade-making").waitFor()
  await page.clock.runFor(31_000)
  await page.getByTestId("arcade-send").waitFor()
  assert.match((await page.getByRole("alert").textContent())!, /still here/)
  await chat(page, "new", true)
  await page.clock.runFor(5_000)
  assert.deepEqual(await sent(page), [])
}))

test("with no AI connected there is nothing to wait for, and the answer comes at once", chromeOnly, send(async page => {
  await chat(page, "new", false)
  await page.getByRole("alert").waitFor()
  assert.deepEqual(await sent(page), [])
}))
