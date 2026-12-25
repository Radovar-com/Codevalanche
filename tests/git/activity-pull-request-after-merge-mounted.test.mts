import assert from "node:assert/strict"
import test from "node:test"
import { preparePullRequestBar, type PullRequestBarEngine } from "../_helpers/conversationPullRequestBarFixture.mts"

test("a merge does not hide the work that comes after it", async t => {
  const mount = await preparePullRequestBar(t)

  await t.test("new files in the folder are offered again", async () => {
    const engine: PullRequestBarEngine = { branch: "feature", changed: [], open: { feature: 7 } }
    const { page, merge, merged, publish, reread } = await mount(engine)
    await merge.getByRole("button").or(merge).first().click()
    await merged.waitFor()
    await reread()
    assert.equal(await merged.count(), 1, "nothing new: the merge stays said")
    engine.changed = ["next.txt"]
    await reread()
    await publish.waitFor()
    assert.equal(await merged.count(), 0)
    await page.close()
  })

  await t.test("the next pull request can be merged", async () => {
    const engine: PullRequestBarEngine = { branch: "feature", changed: [], open: { feature: 7, next: 8 } }
    const { page, merge, merged, reread } = await mount(engine)
    await merge.getByRole("button").or(merge).first().click()
    await merged.waitFor()
    engine.branch = "next"
    await reread()
    await page.getByText("Merge #8").waitFor()
    await page.close()
  })

  await t.test("another conversation does not carry it", async () => {
    const engine: PullRequestBarEngine = { branch: "feature", changed: [], open: { feature: 7 } }
    const { page, merge, merged, openConversation } = await mount(engine)
    await merge.getByRole("button").or(merge).first().click()
    await merged.waitFor()
    await openConversation("second")
    await merged.waitFor({ state: "detached" })
    await page.close()
  })
})
