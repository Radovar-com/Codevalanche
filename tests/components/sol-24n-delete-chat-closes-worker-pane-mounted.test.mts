import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { codevalancheStudioPanesFixtureStubs } from "../_helpers/codevalancheStudioPanesFixture.mts"

// SOL-24n 0025 (Sol's manual verdict on 1.1.75, Delete chat reproduced 2/2): a chat opened from Tasks beside the
// Coordinator lives in the worker pane, not in the route. Deleting it removed its card but left the pane, its title
// and its words (they even came back at scroll). The pane now closes with the chat it shows. The route path
// (a chat already open as the main conversation) is covered by CodevalancheConversationOptionsMenu's navigation.
test("deleting the chat shown beside the Coordinator goes back to the project's list and says so; deleting another chat leaves it", async t => {
  const stubs = codevalancheStudioPanesFixtureStubs()
  Object.assign(stubs.stubsByModule, {
    "app/studio/_components/CodevalancheAppIconBadge": "exports.useAppIconBadgeCurrentConversation=()=>{};",
    "app/studio/_components/containers/AgentChatContainer": "const R=require('react');exports.AgentChatContainer=p=>R.createElement('div',{'data-testid':'worker-chat'},R.createElement('p',null,'Secret words of '+p.conversationId));",
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...stubs, entry: "import '@/tests/_helpers/projectWorkerSplitFixture';" }), {
    viewport: { width: 1280, height: 850 },
  })
  const deleted = (id: string, extra: Record<string, unknown> = { deletedAt: "2026-11-24T21:20:00Z" }) => page.evaluate(([id, extra]) =>
    window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", { detail: { conversation: { id, workspaceId: "w1", ...(extra as object) } } })), [id, extra] as const)
  await page.getByRole("textbox", { name: "Coordinator composer" }).fill("Keep this coordinator draft")
  await page.evaluate(() => (window as any).__open("a"))
  await page.waitForFunction(() => (window as any).__requests.some((request: any) => request.id === "a"), undefined, { timeout: 5000 })
  await page.evaluate(() => (window as any).__requests.filter((request: any) => request.id === "a").forEach((request: any) => request.release()))
  await page.getByText("Secret words of a").waitFor()
  await deleted("b")
  await deleted("a", { title: "renamed" })
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  assert.equal(await page.getByText("Secret words of a").count(), 1, "another chat's deletion, or a rename, leaves the pane")
  await deleted("a")
  // F01 (22 Dec 2026): the pane is the project's; without the chat it shows the project's list and names what left.
  await page.getByTestId("project-list").getByText("Gone: Worker a").waitFor({ timeout: 3000 })
  assert.equal(await page.getByText("Secret words of a").count(), 0, "the deleted chat's words are gone, from the page and its accessibility tree")
  assert.equal(await page.getByText("Worker a", { exact: true }).count(), 0, "and its title")
  assert.equal(await page.getByRole("textbox", { name: "Coordinator composer" }).inputValue(), "Keep this coordinator draft", "the Coordinator stays as it was")
  assert.deepEqual(errors, [])
})
