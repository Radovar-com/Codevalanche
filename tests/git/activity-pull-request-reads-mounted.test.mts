import assert from "node:assert/strict"
import test from "node:test"
import { gate } from "../_helpers/gitPanelMountedFixture.mts"
import { preparePullRequestBar, type PullRequestBarEngine } from "../_helpers/conversationPullRequestBarFixture.mts"

test("the Activity pull request row follows only what was read for this branch", async t => {
  const mount = await preparePullRequestBar(t)

  await t.test("a failed GitHub read keeps the open pull request", async () => {
    let fail = false
    const engine: PullRequestBarEngine = { branch: "feature", changed: ["one.txt"], open: { feature: 7 }, special: request =>
      fail && request.path.includes("/pull-requests") ? { status: 502, body: { ok: false, code: "provider_failed", error: "gh failed" } } : undefined }
    const { page, publish, reread, calls } = await mount(engine)
    await page.getByText("Commit and push").waitFor()
    fail = true
    engine.changed = ["one.txt", "two.txt"]
    const reads = () => calls.filter(call => call.path.endsWith("/pull-requests")).length
    const before = reads()
    await reread()
    await page.getByText(/^2 /u).first().waitFor()
    while (reads() === before) await page.evaluate(() => new Promise(requestAnimationFrame))
    for (let frame = 0; frame < 20; frame++) await page.evaluate(() => new Promise(requestAnimationFrame))
    assert.match((await publish.textContent())!, /Commit and push.*#7/u)
    await page.close()
  })

  await t.test("a slow answer for the branch left behind does not offer its merge", async () => {
    const slow = gate()
    const engine: PullRequestBarEngine = { branch: "feature", changed: [], open: { feature: 7 }, special: async request => {
      if (request.path.endsWith("/pull-requests/7")) await slow.opened
      return undefined
    } }
    const { page, merge, publish, reread, calls } = await mount(engine)
    while (!calls.some(call => call.path.endsWith("/pull-requests/7"))) await page.evaluate(() => new Promise(requestAnimationFrame))
    engine.branch = "main"
    engine.changed = ["one.txt"]
    await reread()
    await publish.waitFor()
    slow.open()
    for (let frame = 0; frame < 20; frame++) await page.evaluate(() => new Promise(requestAnimationFrame))
    assert.equal(await merge.count(), 0)
    assert.match((await publish.textContent())!, /Commit & PR/u)
    await page.close()
  })
})
