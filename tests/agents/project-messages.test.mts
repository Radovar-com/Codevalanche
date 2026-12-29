import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountU1a } from "../_helpers/n10U1aMount.mts"

// 24 Dec 2026: a Coordinator writes to another project of the owner's; the first message waits on the question card.

const message = "How do you check that a user is on a paid plan?\nThe exact file and line, please."
const card = { requestId: "m".repeat(64), question: `Send this message to the project "Web app"?\n\n${message}`, recommended: 0, state: "open", atMs: 1_700_000_000_000,
  projectMessage: { project: "Web app", message },
  options: [{ label: "Allow once", consequence: "Sends this message." }, { label: "Always allow", consequence: "Sends it." }, { label: "Deny", consequence: "Nothing is sent." }] }

test("the card shows the whole message and the owner's three choices, in the owner's language", async t => {
  const { page, errors } = await mountU1a(t, { tasks: [], stubs: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB }, overview: { ownerQuestions: [card] } })
  const shown = page.locator(`[data-decision-key="coordinator_question:${card.requestId}"]`)
  await shown.waitFor()
  assert.equal(await shown.getByTestId("decision-request-title").evaluate(el => getComputedStyle(el).unicodeBidi), "plaintext")
  const words = await shown.innerText()
  assert.match(words, /Send this message to the project “Web app”\?/u)
  assert.ok(words.includes("How do you check that a user is on a paid plan?") && words.includes("The exact file and line, please."), words)
  assert.deepEqual((await shown.getByRole("radio").allInnerTexts()).map(text => text.split("\n")[0]!.trim()), ["Allow once", "Always allow", "Deny"])
  assert.equal(await shown.getByTestId("option-recommended").count(), 0, "the app recommends none of them")
  assert.equal(await shown.getByTestId("provider-question-other").count(), 0)
  await shown.getByRole("radio", { name: /Always allow/ }).click()
  await shown.getByTestId("provider-question-continue").click()
  await page.waitForFunction(() => (window as any).__posts.length === 1, null, { timeout: 15_000 })
  assert.deepEqual(await page.evaluate(() => (window as any).__posts[0].body), { action: "answer_owner_question", requestId: card.requestId, option: 1 })
  assert.deepEqual(errors, [])
})

test("the project's settings have the switch, on until the owner turns it off", () => {
  const rows = readFileSync(new URL("../../app/studio/_components/project-settings/ProjectSettingsAgentDefaults.tsx", import.meta.url), "utf8")
  assert.match(rows, /const messages = input\.configuration\.projectMessages !== false/u)
  assert.match(rows, /project-settings-project-messages-switch" checked=\{messages\}\s+onCheckedChange=\{checked => void change\("messages", \{ projectMessages: checked === true \}\)\}/u)
})
