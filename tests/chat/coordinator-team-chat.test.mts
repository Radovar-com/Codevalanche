import test from "node:test"
import assert from "node:assert/strict"
import { getEnvironment } from "../../lib/config/environment.ts"
import { mountU1a, u1aTask } from "../_helpers/n10U1aMount.mts"

test("the Coordinator chat shows the current review once and sends the exact decision", async t => {
  const teamRevision = "a".repeat(40)
  const files = ["src/contact.ts", "src/pricing.ts", "tests/pages.test.ts"]
  const merge = { state: "ready", target: "main", teamRevision, teamSize: 3, files }
  const task = u1aTask("shop", "Contact", merge, "merge_ready", { conversationId: "cwc_shop" })
  const teamRows = ["b".repeat(40), teamRevision].map(rev =>
    "From Contact (cwc_shop), run -:\n\n[codevalanche:missions.mergeReady] " + JSON.stringify({ ...merge, teamRevision: rev }))
  const { page } = await mountU1a(t, { tasks: [task], overview: { teamRows } })
  const card = page.getByTestId("team-review")
  await card.first().waitFor({ timeout: 10000 })
  assert.equal(await card.count(), 1)
  for (const file of files) assert.ok((await card.innerText()).includes(file))
  for (const label of ["Aplică", "Renunță"]) assert.equal(await card.getByRole("button", { name: label, exact: true }).count(), 1)
  const shot = getEnvironment().TEAM_CARD_SHOT
  if (shot) await card.screenshot({ path: shot })
  await card.getByRole("button", { name: "Aplică", exact: true }).click()
  const posted = await page.evaluate(() => (window as any).__posts.map((p: any) => p.body))
  assert.equal(posted.length, 1)
  assert.equal(posted[0].taskAction, "merge_deliver")
  assert.equal(posted[0].note, teamRevision)
  assert.equal(posted[0].assignmentId, "shop")
})
