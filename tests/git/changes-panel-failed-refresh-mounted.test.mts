import assert from "node:assert/strict"
import test from "node:test"
import { prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"

test("a refresh that could not read Git keeps what was on screen", async t => {
  const mount = await prepareChangesPanel(t)

  for (const [name, failed] of [["an engine error", { status: 500, body: { ok: false, code: "git_failed", error: "git timed out" } }], ["no answer", "unreachable"]] as const)
    await t.test(`${name} keeps the list, the open diff and the unsaved edit`, async () => {
      let fail = false
      const { page, open, editor, refresh, error, errors } = await mount(request => fail && request.query.view === "changes" ? failed : undefined)
      await open("one.txt").click()
      await page.getByRole("button", { name: /edit/iu }).first().click()
      await editor.fill("my unsaved words")
      fail = true
      await refresh.click()
      await error.waitFor()
      assert.equal(await editor.inputValue(), "my unsaved words")
      assert.equal(await open("two.txt").count(), 1)
      assert.equal(await page.getByTestId("git-changes-diff").count(), 1)
      fail = false
      await error.getByRole("button", { name: "Retry" }).click()
      await error.waitFor({ state: "detached" })
      assert.equal(await editor.inputValue(), "my unsaved words")
      assert.deepEqual(errors, [])
      await page.close()
    })

  await t.test("a folder that is no longer a repository still says so", async () => {
    let gone = false
    const { page, open, refresh } = await mount(request => gone && request.query.view === "changes"
      ? { status: 409, body: { ok: false, code: "repository_not_initialized", error: "not a git repository" } } : undefined)
    await open("one.txt").waitFor()
    gone = true
    await refresh.click()
    await page.getByTestId("git-changes-not-a-repository").waitFor()
    assert.equal(await open("one.txt").count(), 0)
    await page.close()
  })
})
