import assert from "node:assert/strict"
import test from "node:test"
import { gate } from "../_helpers/gitPanelMountedFixture.mts"
import { preparePullRequestsPanel, type PullRequestsEngine } from "../_helpers/gitPullRequestsPanelFixture.mts"

test("a merge that ends after another pull request was opened leaves that one on screen", async t => {
  const mount = await preparePullRequestsPanel(t)
  const pending = gate()
  const engine: PullRequestsEngine = { merged: false, watchActive: false, open: 7, special: async request => {
    if (request.method === "POST" && request.body?.action === "merge") {
      await pending.opened
      return { body: { ok: true, localSync: { synced: false } } }
    }
    return undefined
  } }
  const { page, calls } = await mount(engine)
  const reads = (number: number) => calls.filter(call => call.path.endsWith(`/pull-requests/${number}`) && call.method === "GET").length
  const lists = () => calls.filter(call => call.path.endsWith("/pull-requests")).length
  await page.getByTestId("git-pull-request-7").getByRole("button").click()
  await page.getByTestId("git-pull-request-merge-button").click()
  await page.getByTestId("git-pull-request-6").getByRole("button").click()
  await page.locator('[data-pr-number="6"]').waitFor()
  const listed = lists()
  pending.open()
  while (lists() === listed) await page.evaluate(() => new Promise(requestAnimationFrame))
  await page.clock.runFor(1_000)
  for (let frame = 0; frame < 30; frame += 1) await page.evaluate(() => new Promise(requestAnimationFrame))
  assert.equal(await page.getByTestId("git-pull-request-detail").getAttribute("data-pr-number"), "6")
  assert.equal(reads(7), 1, "the merged one is no longer open here")
  assert.equal(reads(6), 1)
  await page.close()
})
