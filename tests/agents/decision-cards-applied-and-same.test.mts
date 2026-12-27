import assert from "node:assert/strict"
import test from "node:test"
import { mountU1a, u1aTask } from "../_helpers/n10U1aMount.mts"

const review = { outcome: "failed", verification: "failed", note: "Lipsește totalul.", round: 3, correctionsEnded: true,
  evidence: { kind: "review", covers: "Se poate plăti cu PayPal.", problems: ["Totalul nu se recalculează."], endedAtMs: 1766400000000 } }
const command = { outcome: "unable", verification: "unable", note: "Testele nu pornesc.", round: 1, canRepeat: true,
  evidence: { kind: "command", command: "npm test", exitCode: 1, covers: "Testele trec." } }
const waiting = (check: object, extra: object = {}) => u1aTask("a", "Plata", null, "accept_or_send_back", { state: "done_not_verified", check, ...extra })
const question = { requestId: "q".repeat(64), question: "Ce culoare?", recommended: 0, state: "open", atMs: 1, options: [{ label: "Roșu", consequence: "" }, { label: "Verde", consequence: "" }] }

test("the same decision reads the same in the project's list and in the agent's conversation", async t => {
  const { page, errors } = await mountU1a(t, { tasks: [waiting(review)] })
  const places = [page.getByTestId("decision-owner"), page.getByTestId("agent-band")]
  for (const card of places) {
    await card.waitFor()
    const text = await card.innerText()
    for (const part of [/Lipsește totalul\./, /Totalul nu se recalculează\./, /de două ori/, /Acceptă cu această limită/, /rămâne marcată|rămâne/, /Se poate repeta doar o verificare făcută cu o comandă aprobată/]) assert.match(text, part)
    await card.getByTestId("agent-evidence-open").click()
    assert.equal(await page.getByTestId("agent-evidence-rows").locator('[data-row="covers"]').innerText(), "Se poate plăti cu PayPal.")
    await page.keyboard.press("Escape")
    await page.getByTestId("agent-evidence-rows").waitFor({ state: "hidden" })
  }
  await page.evaluate(task => (window as any).__setTasks([task]), waiting(command))
  for (const card of places) {
    await card.getByRole("button", { name: "Repetă verificarea" }).waitFor()
    assert.equal(await card.getByTestId("agent-check-no-repeat").count(), 0)
  }
  await page.evaluate(task => (window as any).__setTasks([task]), waiting({ ...command, canRepeat: undefined, checking: true }))
  for (const card of places) await card.getByTestId("agent-check-running").waitFor()
  assert.deepEqual(errors, [])
})

test("a second answer to a question says the one that stands", async t => {
  const { page } = await mountU1a(t, { tasks: [], overview: { ownerQuestions: [question] } })
  await page.getByTestId("decision-question-dismiss").waitFor()
  await page.evaluate(current => { (window as any).__fail = { status: 409, body: { ok: false, error: "missions_question_already_answered", current } } },
    { ...question, state: "answered", chosen: 1 })
  await page.getByTestId("decision-question-dismiss").click()
  const line = page.getByTestId("decision-closed")
  await line.waitFor({ timeout: 10_000 })
  assert.equal((await line.innerText()).trim(), "Alegerea ta nu a schimbat nimic. Era deja hotărât: Verde")
})

test("a choice on work already decided elsewhere says how it was decided", async t => {
  const { page } = await mountU1a(t, { tasks: [waiting(review)] })
  await page.getByTestId("decision-send-back").waitFor()
  await page.evaluate(task => {
    (window as any).__view = { coordinatorConversationId: "coord", threads: [], tasks: [task] }
    ;(window as any).__fail = { status: 409, body: { ok: false, error: "projects_task_revision_stale" } }
  }, u1aTask("a", "Plata", null, null, { state: "done_not_verified", check: review, closedBy: "owner", activeAssignment: false }))
  await page.getByTestId("decision-send-back").click()
  const line = page.getByTestId("decision-closed")
  await line.waitFor({ timeout: 10_000 })
  assert.match(await line.innerText(), /^Alegerea ta nu a schimbat nimic\. Era deja hotărât: .*accept/i)
  assert.equal(await page.getByTestId("decision-failed").count(), 0)
})

test("a refused choice on work that still waits is a failure to try again", async t => {
  const { page } = await mountU1a(t, { tasks: [waiting(review)] })
  await page.getByTestId("decision-accept").waitFor()
  await page.evaluate(task => {
    (window as any).__view = { coordinatorConversationId: "coord", threads: [], tasks: [task] }
    ;(window as any).__fail = { status: 409, body: { ok: false, error: "projects_task_revision_stale" } }
  }, waiting(command, { assignmentRevision: 4 }))
  await page.getByTestId("decision-accept").click()
  await page.getByTestId("decision-failed").waitFor({ timeout: 10_000 })
})
