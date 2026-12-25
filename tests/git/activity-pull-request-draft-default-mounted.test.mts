import assert from "node:assert/strict"
import test from "node:test"
import { preparePullRequestBar, type PullRequestBarEngine } from "../_helpers/conversationPullRequestBarFixture.mts"

for (const readable of [true, false]) test(`Commit & PR ${readable ? "sends the saved draft setting" : "leaves an unread draft setting to the engine"}`, async t => {
  const mount = await preparePullRequestBar(t)
  const engine: PullRequestBarEngine = { branch: "feature", changed: ["one.txt"], open: {}, special: request =>
    !readable && request.query.view === "settings" ? { status: 500, body: { ok: false, code: "settings_unreadable" } } : undefined }
  const { page, publish, calls } = await mount(engine)
  await publish.click()
  await page.getByTestId("conversation-pr-confirm-submit").click()
  await page.getByTestId("conversation-pr-review").getByRole("button").first().click()
  while (!calls.some(call => call.method === "POST" && call.path.endsWith("/pull-requests"))) await page.evaluate(() => new Promise(requestAnimationFrame))
  const sent = calls.find(call => call.method === "POST" && call.path.endsWith("/pull-requests"))!.body!
  assert.equal(sent.draft, readable ? true : undefined, "lib.rs applies the saved default only when draft is absent")
})
