import assert from "node:assert/strict"
import test from "node:test"
import type { GitPanelAnswer } from "../_helpers/gitPanelMountedFixture.mts"
import { preparePullRequestBar, type PullRequestBarEngine } from "../_helpers/conversationPullRequestBarFixture.mts"

test("files that could not be read are not confirmed as none", async t => {
  const mount = await preparePullRequestBar(t)
  for (const failed of [{ status: 500, body: { ok: false, code: "git_failed", error: "git timed out" } }, "unreachable"] satisfies GitPanelAnswer[]) {
    let fail = true
    const engine: PullRequestBarEngine = { branch: "main", changed: ["one.txt"], open: {}, special: request => fail && request.query.view === "changes" ? failed : undefined }
    const { page, publish, calls } = await mount(engine)
    await publish.click()
    while (!calls.some(call => call.query.view === "changes")) await page.evaluate(() => new Promise(requestAnimationFrame))
    await page.getByTestId("conversation-commit-and-pr-loading").waitFor({ state: "detached" })
    assert.equal(await page.getByTestId("conversation-pr-confirm").count(), 0)
    await page.getByText("Could not read the project's changes.").waitFor()
    fail = false
    await publish.click()
    await page.getByTestId("conversation-pr-confirm").getByText("one.txt").waitFor()
    await page.close()
  }
})
