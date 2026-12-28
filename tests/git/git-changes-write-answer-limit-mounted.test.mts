/**
 * A commit from the Changes pane runs dozens of Git commands inside one request
 * (137 s measured in the engine with 3 s for each command). The pane waits for that
 * answer; it does not say it could not reach the repository about a commit being made.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { changesAnswer, prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"
import { gate } from "../_helpers/gitPanelMountedFixture.mts"

test("the Changes pane waits for a slow commit, not for a silent read", async t => {
  const mount = await prepareChangesPanel(t)

  await t.test("a commit answered after 137 s is a commit", async () => {
    const asked = gate()
    const made = gate()
    const { page, error, calls } = await mount(async request => {
      if (request.method !== "POST") return undefined
      asked.open()
      await made.opened
      return { status: 409, body: { ok: false, code: "status_stale" } }
    })
    await page.getByTestId("git-change-select-unstaged:one.txt").click()
    await page.getByTestId("git-commit-message").fill("slow disk")
    await page.getByTestId("git-commit-submit").click()
    await asked.opened
    await page.clock.runFor(137_000)
    assert.equal(await error.count(), 0, "nothing is called failed while the engine works")
    made.open()
    await error.waitFor()
    assert.equal(calls.filter(request => request.method === "POST").length, 1)
  })

  await t.test("control: a list nobody answers still ends at the read limit", async () => {
    let silent = false
    const asked = gate()
    const { page, error, refresh } = await mount(request => {
      if (!silent || request.query.view !== "changes") return undefined
      asked.open()
      return new Promise(() => {})
    })
    silent = true
    await refresh.click()
    await asked.opened
    await page.clock.runFor(36_000)
    await error.waitFor()
  })
  await t.test("a commit whose answer cannot be read is not called refused, and the list is read again", async () => {
    let committed = false
    const { page, error, calls } = await mount(request => {
      if (request.method === "POST") {
        committed = true
        return { body: { ok: true, commit: { sha: "b".repeat(40) } } }
      }
      if (!committed || request.query.view !== "changes") return undefined
      const { body } = changesAnswer(request) as { body: { changes: Record<string, unknown> } }
      return { body: { ...body, changes: { ...body.changes, headSha: "b".repeat(40), statusToken: "after", unstaged: [] } } }
    })
    await page.getByTestId("git-change-select-unstaged:one.txt").click()
    await page.getByTestId("git-commit-message").fill("made, not told")
    await page.getByTestId("git-commit-submit").click()
    await error.waitFor()
    const said = await error.innerText()
    assert.match(said, /do not know whether it was saved/)
    assert.doesNotMatch(said, /refused/)
    assert.equal(await page.getByTestId("git-change-select-unstaged:one.txt").count(), 0, "the list is what Git says now")
    assert.equal(calls.filter(request => request.method === "POST").length, 1, "nothing is sent again")
  })
})
