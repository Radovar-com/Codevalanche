import assert from "node:assert/strict"
import test from "node:test"
import { changesEntry, changesStatus, prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Changes reserves a bordered action strip only when a file action is available", async t => {
  const mount = await prepareChangesPanel(t)
  let state: "failed" | "clean" | "changed" = "failed"
  const { page, error, refresh, calls, errors } = await mount(request => {
    if (request.query.view !== "changes") return
    if (state === "failed") return { status: 500, body: { ok: false, code: "git_failed", error: "git timed out" } }
    const changed = state === "changed"
    return { body: { ok: true, changes: changesStatus({
      statusToken: state, unstaged: changed ? [changesEntry("one.txt")] : [],
      staged: changed ? [{ ...changesEntry("two.txt", " "), indexStatus: "M" }] : [] }) } }
  })
  await page.setViewportSize({ width: 375, height: 620 })
  await page.addStyleTag({ content: await onboardingBrowserCss() })
  const panel = page.getByTestId("git-changes-panel")
  const stage = panel.getByTestId("git-changes-stage")
  const unstage = panel.getByTestId("git-changes-unstage")
  const before = panel.getByTestId("git-change-select-unstaged:one.txt")
  const after = panel.getByTestId("git-change-select-staged:two.txt")
  const observations: { step: number; emptyBars: number[]; stage: boolean; unstage: boolean }[] = []
  async function inspect(step: number) {
    await page.evaluate(async () => { await document.fonts.ready })
    if (shotsFolder) await page.screenshot({
      path: shotsFolder + "/deep-git-bar-" + step + ".png", animations: "disabled",
    })
    const emptyBars = await panel.evaluate(root => Array.from(root.children).flatMap(el => {
      const style = getComputedStyle(el)
      const height = el.getBoundingClientRect().height
      return height > 0 && parseFloat(style.borderTopWidth) > 0 && el.childElementCount === 0 && !el.textContent?.trim() ? [height] : []
    }))
    observations.push({ step, emptyBars, stage: await stage.isVisible(), unstage: await unstage.isVisible() })
  }
  await error.waitFor()
  await inspect(1)
  state = "clean"
  await error.getByRole("button", { name: "Retry" }).press("Enter")
  await page.getByTestId("git-changes-empty").waitFor()
  await inspect(2)
  state = "changed"
  await refresh.click()
  await before.waitFor()
  await inspect(3)
  await before.check()
  await stage.waitFor()
  await inspect(4)
  await before.uncheck()
  await after.check()
  await unstage.waitFor()
  await inspect(5)
  await after.uncheck()
  await inspect(6)
  t.diagnostic(JSON.stringify(observations))
  assert.deepEqual(errors, [])
  assert.equal(calls.filter(c => c.method === "POST").length, 0)
  assert.deepEqual(observations.map(o => [o.stage, o.unstage]), [
    [false, false], [false, false], [false, false], [true, false], [false, true], [false, false],
  ])
  assert.deepEqual(observations.flatMap(o => o.emptyBars), [])
})
