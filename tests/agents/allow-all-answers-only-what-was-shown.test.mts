import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { mountU1a } from "../_helpers/n10U1aMount.mts"

const command = "npm run clean"
/** What DECISIONS holds while these agents wait on the same command, each in its own folder. */
function waiting(agents: readonly string[]) {
  const projection = (agent: string) => ({ runId: `run-${agent}`, status: "waiting_for_approval", eventRefs: [], pendingApproval: {
    approvalId: `ask-${agent}`, scope: "terminal.exec", title: "Run a command", commandPreview: command, cwd: `C:/work/${agent}`, expectedRequestEventRef: `event-${agent}` } })
  return buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations: agents.map(agent => ({ id: `chat-${agent}`, title: agent })),
    running: agents.map(agent => ({ workspaceId: "w1", conversationId: `chat-${agent}`, runId: `run-${agent}`, needsAttention: true, liveness: "live" })) as never,
    projections: new Map(agents.map(agent => [`run-${agent}`, projection(agent)])) as never }).waiting
}

test("an agent that asks while the owner is on Allow all is not answered with the others", async t => {
  assert.deepEqual(waiting(["ana", "bob"]).map(card => card.kind), ["group"])
  const { page, errors } = await mountU1a(t, { tasks: [], waiting: waiting(["ana", "bob"]) })
  const side = page.getByTestId("u1a-side"), all = side.getByTestId("decision-allow-all"), folders = side.locator("[data-kind=group] .cv-decision-folder")
  const show = (agents: readonly string[]) => page.evaluate(cards => { (window as any).__waiting = cards; (window as any).__setTasks([]) }, waiting(agents) as unknown as object[])
  await all.hover()
  await show(["ana", "bob", "eve"])
  await side.getByText("C:/work/eve").waitFor()
  assert.deepEqual(await folders.allTextContents(), ["C:/work/ana", "C:/work/bob"], "the group is still what the owner read")
  assert.equal(await side.getByTestId("decision-card").count(), 2, "the new request waits on its own card")
  await page.mouse.move(900, 600)
  await page.waitForFunction(() => document.querySelectorAll("[data-kind=group] .cv-decision-folder").length === 3)
  await all.hover()
  await show(["ana", "bob", "eve", "dan"])
  await side.getByText("C:/work/dan").waitFor()
  await all.click()
  await side.getByTestId("decision-done").nth(2).waitFor()
  const answered = await side.getByTestId("decision-done").allTextContents()
  assert.equal(answered.length, 3)
  assert.equal(answered.some(line => line.includes("dan")), false)
  assert.deepEqual(errors, [])
})
