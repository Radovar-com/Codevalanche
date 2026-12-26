import assert from "node:assert/strict"
import test from "node:test"
import { preparePullRequestsPanel, type PullRequestsEngine } from "../_helpers/gitPullRequestsPanelFixture.mts"

test("the draft choice goes out only when it is known", async t => {
  const mount = await preparePullRequestsPanel(t)

  for (const readable of [false, true]) await t.test(readable ? "an unticked Draft is sent as the person's choice" : "unread settings leave the draft choice to the engine", async () => {
    const engine: PullRequestsEngine = { merged: false, watchActive: false, open: 0, special: request =>
      !readable && request.query.view === "settings" ? { status: 500, body: { ok: false, code: "settings_unreadable" } } : undefined }
    const { page, calls } = await mount(engine)
    await page.getByTestId("git-pull-request-create-open").click()
    const form = page.getByTestId("git-pull-request-create")
    await form.locator("input[required]").fill("Title")
    if (readable) await page.getByTestId("git-pull-request-draft").uncheck()
    await form.locator("button[type=submit]").click()
    await page.getByTestId("git-pull-request-created").waitFor()
    const created = calls.find(call => call.method === "POST")!.body!
    if (readable) assert.equal(created.draft, false)
    else assert.equal("draft" in created, false, "lib.rs applies the saved default only when draft is absent")
    await page.close()
  })
})
