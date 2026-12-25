import assert from "node:assert/strict"
import test from "node:test"
import { preparePullRequestsPanel } from "../_helpers/gitPullRequestsPanelFixture.mts"

test("a list cut at its limit says so", async t => {
  const mount = await preparePullRequestsPanel(t)

  await t.test("more open pull requests than one read holds are not counted as all of them", async () => {
    const { page } = await mount({ merged: false, watchActive: false, open: 45 })
    await page.getByTestId("git-pull-request-1").waitFor()
    assert.equal(await page.getByTestId("git-pull-requests-summary").textContent(), "45 pull requests")
    assert.equal(await page.getByTestId("git-pull-requests-older").count(), 0)
    await page.close()
    const many = await mount({ merged: false, watchActive: false, open: 130 })
    await many.page.getByTestId("git-pull-requests-older").waitFor()
    assert.equal(await many.page.getByTestId("git-pull-requests-older").textContent(), "This list stops at the latest 100. Older ones are not shown.")
    await many.page.close()
  })
})
