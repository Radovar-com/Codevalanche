import assert from "node:assert/strict"
import test from "node:test"
import { changesStatus, prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Changes invites selection only when there is a file to choose, including after Retry", async t => {
  const mount = await prepareChangesPanel(t)
  let state: "failed" | "clean" | "ready" = "failed"
  const { page, error, refresh, open, calls, errors } = await mount(request => {
    if (request.query.view !== "changes" || state === "ready") return
    if (state === "failed") return { status: 500, body: { ok: false, code: "git_failed", error: "git timed out" } }
    return { body: { ok: true, changes: changesStatus({ statusToken: "clean" }) } }
  })
  await page.setViewportSize({ width: 420, height: 680 })
  await page.addStyleTag({ content: await onboardingBrowserCss() })
  const results: boolean[] = []
  const capture = async (step: number) => {
    await page.evaluate(async () => { await document.fonts.ready })
    if (shotsFolder) await page.screenshot({
      path: shotsFolder + "/file-hint-" + step + ".png", animations: "disabled",
    })
    results.push(await page.getByTestId("git-changes-diff-empty").isVisible())
  }
  await error.waitFor()
  await capture(1)
  state = "clean"
  await error.getByRole("button", { name: "Retry" }).press("Enter")
  await page.getByTestId("git-changes-empty").waitFor()
  await capture(2)
  state = "ready"
  await refresh.click()
  await open("one.txt").waitFor()
  await capture(3)
  await open("one.txt").press("Enter")
  await page.getByTestId("git-changes-diff").waitFor()
  await capture(4)
  assert.equal(calls.filter(c => c.method === "POST").length, 0)
  assert.deepEqual(errors, [])
  assert.deepEqual(results, [false, false, true, false])
})
