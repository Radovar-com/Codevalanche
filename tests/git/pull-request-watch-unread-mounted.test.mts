import assert from "node:assert/strict"
import test from "node:test"
import { preparePullRequestsPanel, type PullRequestsEngine } from "../_helpers/gitPullRequestsPanelFixture.mts"

test("the watch line says only what was read", async t => {
  const mount = await preparePullRequestsPanel(t)

  await t.test("a watch that cannot be read is not called stopped", async () => {
    let refuse = false
    const engine: PullRequestsEngine = { merged: false, watchActive: true, open: 7, special: request =>
      refuse && request.path.endsWith("/watch") && request.method === "GET"
        ? { status: 503, body: { ok: false, code: "provider_unavailable", error: "Pull request watch owner is unavailable." } } : undefined }
    const { page, toggle, status, calls } = await mount(engine)
    await page.getByTestId("git-pull-request-7").getByRole("button").click()
    await page.getByRole("button", { name: "Stop watching" }).waitFor()
    refuse = true
    const reads = calls.filter(call => call.path.endsWith("/watch")).length
    await page.clock.runFor(16_000)
    await page.getByText("Automatic watching could not complete its request.").waitFor()
    assert.ok(calls.filter(call => call.path.endsWith("/watch")).length > reads)
    assert.equal(await toggle.textContent(), "Stop watching")
    assert.notEqual(await status.textContent(), "Not watching.")
    // Opened while it cannot be read: nothing is claimed either way.
    await page.getByTestId("git-pull-request-6").getByRole("button").click()
    await page.locator('[data-pr-number="6"]').waitFor()
    await page.getByText("Automatic watching could not complete its request.").waitFor()
    assert.equal(await toggle.count(), 0)
    assert.equal(await status.count(), 0)
    refuse = false
    await page.clock.runFor(16_000)
    await page.getByRole("button", { name: "Stop watching" }).waitFor()
    await page.getByText("Automatic watching could not complete its request.").waitFor({ state: "detached" })
    await page.close()
  })
})
