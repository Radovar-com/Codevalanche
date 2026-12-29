import type { Page } from "@playwright/test"
import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

const studio = `
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { CodevalancheStudioPaneBar } from "./app/studio/_components/CodevalancheStudioPaneBar.tsx"
import { CodevalancheStudioProjectKindMenu, CodevalancheStudioProjectKindTag } from "./app/studio/_components/CodevalancheStudioProjectTools.tsx"
import { CodevalancheStudioNewHubDialog } from "./app/studio/_components/CodevalancheStudioNewHubDialog.tsx"
import { readCodevalancheStudioProjectSetup, writeCodevalancheStudioProjectSetup } from "./app/studio/_components/codevalancheStudioProjectKind.ts"
import { bindArcadeStudio } from "./app/studio/_components/codevalancheArcadeEntry.ts"
const qa = window.qa = { write: writeCodevalancheStudioProjectSetup, read: readCodevalancheStudioProjectSetup, posts: [], created: null }
window.fetch = async (url, init) => {
  if (init?.method === "POST") qa.posts.push(String(url).split("?")[0])
  return String(url).includes("/conversations") ? Response.json({ ok: true, conversation: { id: "made", workspaceId: "new", title: "x", archived: false, createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z" } })
    : Response.json(init?.method === "POST" ? { ok: true, workspace: { id: "new", name: JSON.parse(init.body).name } } : { ok: true })
}
bindArcadeStudio({ projects: [], selected: { workspaceId: "a", conversationId: "c" }, conversations: () => [], mayOpen: () => true, projectMade() {}, reveal() {} })
function Window() {
  const [open, setOpen] = useState([]), [changed, setChanged] = useState(0)
  qa.changed = setChanged
  return <><CodevalancheStudioProjectKindMenu workspaceId="a"/><CodevalancheStudioProjectKindTag workspaceId="a"/>
    <CodevalancheStudioPaneBar selectedWorkspaceId="a" mix={{ active: false, open() {} }} presentKinds={[]} openKinds={open} badges={{ changedFileCount: changed, terminalBusy: false, sideChatUnread: false }}
      onToggle={kind => setOpen(now => now.includes(kind) ? now.filter(item => item !== kind) : [...now, kind])}/></>
}
const root = createRoot(document.getElementById("app"))
qa.bar = () => root.render(<Window/>)
qa.ask = choice => root.render(<CodevalancheStudioNewHubDialog variant="project" open choice={choice} onOpenChange={() => {}} subject={{ tenantId: "t", userId: "u" }}
  openCoordinator={async () => "lead"} onCreated={made => { qa.created = made }}/>)
`
const inWindow = (run: (page: Page) => Promise<void>) => () => mixPage(studio, async page => {
  await page.waitForFunction("!!window.qa")
  await run(page)
}, [])
const bar = (page: Page) => page.locator('[data-testid^="codevalanche-pane-bar-"]:is(button)').evaluateAll(buttons => buttons.map(button => (button.getAttribute("data-testid") ?? "").replace("codevalanche-pane-bar-", "")))

test("a project without a type keeps every tool it had and gets nothing new", chromeOnly, inWindow(async page => {
  await page.evaluate("qa.bar()")
  await page.getByTestId("codevalanche-pane-bar-mix").waitFor()
  const shown = await bar(page)
  for (const tool of ["files", "changes", "browser", "terminal", "chat", "artifacts", "mix"]) assert.ok(shown.includes(tool), tool)
  assert.equal(shown.includes("game"), false)
  assert.equal(shown.includes("more"), false)
  assert.equal(await page.getByTestId("project-kind-menu").count(), 0)
  assert.equal(await page.getByTestId("project-kind-tag").count(), 0)
}))

test("a type hides the other tools, the menu adds them, and a tool that was used stays when the type changes", chromeOnly, inWindow(async page => {
  await page.evaluate(`qa.write("a", { kind: "game", tools: ["files", "game"] })`)
  await page.evaluate("qa.bar()")
  await page.getByTestId("codevalanche-pane-bar-game").waitFor()
  assert.deepEqual(await bar(page), ["files", "chat", "game", "more"])
  // Work that appears by itself brings its tool.
  await page.evaluate("qa.changed(2)")
  await page.getByTestId("codevalanche-pane-bar-changes").waitFor()
  await page.getByTestId("codevalanche-pane-bar-more").click()
  assert.equal(await page.getByTestId("add-tool-changes").count(), 0)
  await page.getByTestId("add-tool-terminal").click()
  assert.equal(await page.getByTestId("codevalanche-pane-bar-terminal").getAttribute("aria-pressed"), "true")
  await page.getByTestId("codevalanche-pane-bar-terminal").click()
  await page.evaluate("qa.changed(0)")
  await page.getByTestId("project-kind-menu").click()
  await page.getByTestId("project-kind-document").click()
  await page.getByTestId("codevalanche-pane-bar-artifacts").waitFor()
  assert.deepEqual((await bar(page)).sort(), ["artifacts", "changes", "chat", "files", "more", "terminal"])
  assert.equal(await page.evaluate(`qa.read("a").kind`), "document")
}))

test("New project guesses from the name, lets the person decide, and Enter creates it", chromeOnly, inWindow(async page => {
  await page.evaluate("qa.ask()")
  const name = page.getByTestId("new-hub-name"), checked = (kind: string) => page.locator(`[data-testid="new-project-kind-${kind}"][aria-checked="true"]`).waitFor()
  await checked("code")
  assert.equal(await page.getByTestId("new-hub-create").isDisabled(), true)
  await name.fill("Summer game")
  await checked("game")
  await page.getByTestId("new-project-kind-document").click()
  await name.fill("Another game")
  await checked("document")
  await page.getByTestId("new-project-idea-plan").click()
  await name.press("Enter")
  await page.waitForFunction("!!qa.created")
  const made = await page.evaluate<{ conversationId: string; goalSent: boolean; setup: unknown }>("qa.created")
  assert.equal(made.conversationId, "lead")
  assert.equal(made.goalSent, false)
  assert.deepEqual(made.setup, { kind: "document", tools: ["files", "artifacts"] })
  assert.equal(await page.evaluate("qa.posts.length"), 1)
}))

test("New project opened for a video keeps the chosen format, and without a Coordinator its video has a saved conversation", chromeOnly, inWindow(async page => {
  await page.evaluate(`qa.ask({ kind: "video", idea: "youtube" })`)
  await page.locator('[data-testid="new-project-idea-youtube"][aria-pressed="true"]').waitFor()
  await page.getByTestId("new-hub-name").fill("My website")
  await page.locator('[data-testid="new-project-kind-video"][aria-checked="true"]').waitFor()
  await page.getByTestId("new-project-coordinator-switch").click()
  await page.getByTestId("new-hub-create").click()
  await page.waitForFunction("!!qa.created")
  const made = await page.evaluate<{ conversationId: string; idea: string; coordinator: boolean }>("qa.created")
  assert.deepEqual([made.conversationId, made.idea, made.coordinator], ["made", "youtube", false])
}))
