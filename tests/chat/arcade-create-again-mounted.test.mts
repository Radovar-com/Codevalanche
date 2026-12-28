import type { Page } from "@playwright/test"
import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

// The real Arcade page and the real way it makes a project and a conversation. The app's own engine is played by fetch.
const fixture = `
import { useMemo, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import Arcade from "./components/arcade/Arcade.tsx"
import { arcadePlaces } from "./app/studio/_components/codevalancheArcadePlaces.ts"
import { createEmptyStudioAppUiStateDocument } from "./lib/codevalanche/studio/studioUiStateDocument.ts"
const beside = document.body.appendChild(document.createElement("section"))
beside.id = "beside"
const dock = { target: beside, claim: () => () => {} }
const Frame = ({ title, path, action, search, filters, children }) => <main><h1>{title}</h1>{path?.map((step, at) => <button key={at} data-testid={at === path.length - 1 ? "board-back" : "board-back-home"} onClick={step.onClick}>{step.label}</button>)}{action}{search}{filters}{children}</main>
const qa = window.qa = { projects: 0, conversations: 0, refuse: 0, told: 0, sent: [], ready: false, last: null }
window.fetch = async (url, init) => {
  if (init?.method !== "POST") return String(url).includes("studio-ui-state") ? Response.json({ ok: true, studioUiState: { ...createEmptyStudioAppUiStateDocument({ tenantId: "t", userId: "u" }), lastModelChoicePreference: qa.last } }) : Response.json({ ok: true })
  if (String(url).includes("/conversations")) {
    if (qa.refuse-- > 0) return Response.json({ ok: false }, { status: 500 })
    const id = "c" + ++qa.conversations
    return Response.json({ ok: true, conversation: { id, workspaceId: String(url).split("/workspaces/")[1].split("/")[0], title: "x", archived: false, createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z" } })
  }
  return Response.json({ ok: true, workspace: { id: "p" + ++qa.projects, name: JSON.parse(init.body).name } })
}
function Window() {
  const [board, show] = useState(true), [here, go] = useState(JSON.stringify(["other", "c"])), [projects, know] = useState([]), [, draw] = useState(0)
  qa.show = show; qa.draw = draw; qa.here = here
  const made = useRef(undefined)
  const studio = useMemo(() => ({ projects, selected: { workspaceId: "other", conversationId: "c" }, conversations: () => null, mayOpen: () => true,
    projectMade: () => { qa.told++; know([{ id: "p1", name: "My games" }]) }, reveal: (project, conversation, created) => { if (created) know([{ id: project, name: "My games" }]); go(JSON.stringify([project, conversation])) } }), [projects])
  const places = useMemo(() => arcadePlaces(studio, made), [studio])
  const page = useMemo(() => ({ active: board, presses: 0, show: () => show(true), leave: () => show(false), Frame }), [board])
  const [open, set] = useState(true)
  qa.open = set
  return open ? <Arcade profileKey="p" locale="en" page={page} places={places} workshopDock={dock} agentConversationId={here} agentReady={qa.ready}
    onLaunchInAgent={async text => { qa.sent.push(text); return "accepted" }} onClose={() => set(false)}/> : null
}
qa.start = () => createRoot(document.getElementById("app")).render(<Window/>)
`
const arcade = (run: (page: Page) => Promise<void>) => () => mixPage(fixture, async page => {
  await page.clock.install()
  await page.evaluate("qa.start()")
  await run(page)
}, [])
const describe = async (page: Page, idea: string) => {
  await page.getByTestId("arcade-create-game").click()
  await page.locator('[data-template="own"]').click()
  await page.getByTestId("arcade-idea").fill(idea)
}
const CODEX_CHOICE = { connectionId: "0123456789abcdef0123456789abcdef", driverId: "codex", harnessId: "codex", modelId: "gpt-6-sol" }
const counted = (page: Page) => page.evaluate("[qa.projects, qa.conversations]")

test("a game that could not start goes on from the project and the conversation it already made", chromeOnly, arcade(async page => {
  await page.evaluate("qa.refuse = 1")
  await describe(page, "a fox in the snow")
  await page.getByTestId("arcade-send").click()
  await page.getByRole("alert").waitFor()
  assert.deepEqual(await counted(page), [1, 0])
  assert.equal(await page.evaluate("qa.told"), 1)
  await page.getByTestId("arcade-send").click()
  await page.waitForFunction(`qa.here === '["p1","c1"]'`)
  // The agent never becomes ready: the message is given up, and the empty conversation is not made twice.
  await page.evaluate("qa.show(true)")
  await page.clock.runFor(31_000)
  await page.evaluate("qa.show(false)")
  await page.locator('#beside [data-testid="arcade-send"]').click()
  await page.evaluate("qa.ready = true; qa.draw(1)")
  await page.waitForFunction("qa.sent.length === 1")
  assert.deepEqual(await counted(page), [1, 1])
  assert.match(await page.evaluate<string>("qa.sent[0]"), /a fox in the snow/)
}))

test("a game idea waits while the person is on another page, and one the person dropped does not come back", chromeOnly, arcade(async page => {
  await describe(page, "a fox in the snow")
  await page.evaluate("qa.show(false)")
  await page.waitForFunction("!document.querySelector('[data-testid=arcade-idea]')")
  await page.evaluate("qa.show(true); qa.open(true)")
  await page.getByTestId("arcade-create-game").click()
  assert.equal(await page.getByTestId("arcade-idea").inputValue(), "a fox in the snow")
  assert.equal(await page.evaluate("qa.sent.length + qa.projects + qa.conversations"), 0)
  await page.getByTestId("arcade-create-back").click()
  await page.getByTestId("arcade-create").waitFor()
  await page.evaluate("qa.show(false)")
  await page.waitForFunction("!document.querySelector('[data-testid=arcade-create]')")
  await page.evaluate("qa.show(true); qa.open(true)")
  await page.getByTestId("arcade-create-game").click()
  await page.getByTestId("arcade-create").waitFor()
}))

test("a new conversation says that it uses the subscription when the agent chosen last is on one", chromeOnly, arcade(async page => {
  const note = page.getByText("This sends one message to your agent", { exact: false })
  await describe(page, "a fox in the snow")
  assert.doesNotMatch(await note.innerText(), /subscription/)
  await page.getByTestId("arcade-create-back").click()
  await page.evaluate(`qa.last = ${JSON.stringify({ modelChoice: CODEX_CHOICE, reasoningEffort: null })}`)
  await page.locator('[data-template="own"]').click()
  await page.getByText("It uses your subscription.", { exact: false }).waitFor()
  assert.match(await note.innerText(), /It uses your subscription\./)
}))
