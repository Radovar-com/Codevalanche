import assert from "node:assert/strict"
import test from "node:test"
import { gate } from "../_helpers/gitPanelMountedFixture.mts"
import { preparePullRequestsPanel, type PullRequestsEngine } from "../_helpers/gitPullRequestsPanelFixture.mts"

test("the open pull request follows a merge and a list refresh", async t => {
  const mount = await preparePullRequestsPanel(t)

  await t.test("a merged pull request is no longer offered for merging", async () => {
    const engine: PullRequestsEngine = { merged: false, watchActive: false, open: 7 }
    const { page, calls, errors } = await mount(engine)
    await page.getByTestId("git-pull-request-7").getByRole("button").click()
    await page.getByTestId("git-pull-request-merge-button").click()
    await page.getByTestId("git-pull-requests").getByText("No open pull requests").first().waitFor()
    await page.getByTestId("git-pull-request-merge").waitFor({ state: "detached" })
    assert.equal(await page.getByTestId("git-pull-request-detail").count(), 1, "the merged pull request stays on screen")
    assert.equal(calls.filter(call => call.body?.action === "merge").length, 1)
    assert.deepEqual(errors, [])
    await page.close()
  })

  await t.test("a refresh during Watch does not take the watch button away", async () => {
    const pending = gate()
    const engine: PullRequestsEngine = { merged: false, watchActive: false, open: 7, special: async request => {
      if (request.path.endsWith("/watch") && request.method === "POST") await pending.opened
      return undefined
    } }
    const { page, toggle, calls } = await mount(engine)
    await page.getByTestId("git-pull-request-7").getByRole("button").click()
    await toggle.click()
    await toggle.waitFor({ state: "detached" })
    const lists = () => calls.filter(call => call.path.endsWith("/pull-requests")).length
    const before = lists()
    await page.getByTestId("git-pull-requests-refresh").click()
    while (lists() === before) await page.evaluate(() => new Promise(requestAnimationFrame))
    pending.open()
    await page.getByRole("button", { name: "Stop watching" }).waitFor()
    await page.close()
  })
})
