import assert from "node:assert/strict"
import test from "node:test"
import { readCodevalancheRecommendedOption } from "../../lib/agent/codevalancheRecommendedOption.ts"
import { mountU1a } from "../_helpers/n10U1aMount.mts"

// Maintainer, 23 Dec 2026: when an agent or the Coordinator asks, the option it recommends carries a mark.

test("the ending an agent writes is read in any language, and nothing else is a recommendation", () => {
  for (const [label, words] of [["Postgres (Recommended)", "Postgres"], ["Da, acum (Recomandat)", "Da, acum"], ["PostgreSQL（推荐）", "PostgreSQL"],
    ["Ja (empfohlen)", "Ja"], ["نعم (موصى به)", "نعم"], ["SQLite (local) [RECOMMENDED]", "SQLite (local)"]] as const) {
    assert.deepEqual(readCodevalancheRecommendedOption(label), { label: words, recommended: true }, label)
  }
  for (const label of ["Postgres", "Recommended", "(Recommended)", "Keep the recommended size", "SQLite (local)", "Skip (not recommended)"]) {
    assert.deepEqual(readCodevalancheRecommendedOption(label), { label, recommended: false }, label)
  }
})

const ownerQuestion = { requestId: "q".repeat(64), question: "Publicăm versiunea acum?", recommended: 0, state: "open", atMs: 1_700_000_000_000,
  options: [{ label: "Da, acum", consequence: "Versiunea ajunge la toți utilizatorii azi." }, { label: "Mâine", consequence: "Mai rulăm o probă peste noapte." }] }
const agentQuestion = (labels: string[]) => ({ kind: "question", key: "question:r1:a1", conversationId: "chat-1", title: "Baza de date", at: "2026-12-23T07:00:00.000Z", runId: "r1",
  index: 1, of: 1, requestRef: null, projection: { runId: "r1", pendingUserQuestion: { requestId: "a1" } }, question: { requestId: "a1", toolCallId: "a1", providerId: "anthropic", status: "waiting",
    requestedAt: "2026-12-23T07:00:00.000Z", expiresAt: "", answers: null, questions: [{ id: "question_1", prompt: "Ce bază de date folosim?", multiSelect: false, allowOther: true,
      options: labels.map((label, index) => ({ id: `option_${index + 1}`, label, description: index ? "Fără server de pornit." : "Merge cu mai mulți utilizatori." })) }] } })

test("both askers' cards mark the recommended option; choosing it sends the choice, and own words go as the owner's", async t => {
  const { page, errors } = await mountU1a(t, { tasks: [], overview: { ownerQuestions: [ownerQuestion] }, waiting: [agentQuestion(["Postgres (Recommended)", "SQLite"])] })
  const agent = page.locator('[data-decision-key="question:r1:a1"]')
  const coordinator = page.locator(`[data-decision-key="coordinator_question:${ownerQuestion.requestId}"]`)
  for (const [card, words] of [[agent, "Postgres"], [coordinator, "Da, acum"]] as const) {
    await card.waitFor()
    assert.equal(await card.getByTestId("option-recommended").count(), 1, "one mark a card")
    const option = card.getByRole("radio").filter({ has: page.getByTestId("option-recommended") })
    assert.match(await option.innerText(), new RegExp(`^${words}\\s+Recomandat\\s`))
    assert.equal(await option.getAttribute("aria-checked"), "false", "marked, not chosen for the owner")
    const cut = await card.getByTestId("option-recommended").evaluate(pill => [...pill.children].some(part => part.scrollWidth > part.clientWidth))
    assert.equal(cut, false, "the mark is whole in the narrow left bar")
  }
  assert.doesNotMatch(await agent.innerText(), /\(Recommended\)/)

  await coordinator.getByTestId("provider-question-other").fill("Da, dar numai pe Windows")
  await coordinator.getByTestId("provider-question-continue").click()
  await page.waitForFunction(() => (window as any).__posts.length === 1, null, { timeout: 15_000 })
  assert.deepEqual(await page.evaluate(() => (window as any).__posts[0].body),
    { action: "answer_owner_question", requestId: ownerQuestion.requestId, free: "Da, dar numai pe Windows" })
  assert.deepEqual(errors, [])
})

test("the Coordinator's recommended option goes to the engine as its number", async t => {
  const { page } = await mountU1a(t, { tasks: [], overview: { ownerQuestions: [ownerQuestion] } })
  await page.getByRole("radio", { name: /Da, acum/ }).click()
  await page.getByTestId("provider-question-continue").click()
  await page.waitForFunction(() => (window as any).__posts.length === 1, null, { timeout: 15_000 })
  assert.deepEqual(await page.evaluate(() => (window as any).__posts[0].body), { action: "answer_owner_question", requestId: ownerQuestion.requestId, option: 0 })
})

test("an agent that recommends nothing gets no mark", async t => {
  const { page } = await mountU1a(t, { tasks: [], waiting: [agentQuestion(["Postgres", "SQLite"])] })
  await page.getByRole("radio").first().waitFor()
  assert.equal(await page.getByTestId("option-recommended").count(), 0)
})
