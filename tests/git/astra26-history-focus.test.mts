import assert from "node:assert/strict"
import test from "node:test"
import { prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("History moves focus to Back and returns to the same visible commit after a read or a failed read", async t => {
  const history = Array.from({length:36}, (_, i) => ({
    sha:(i + 1).toString(16).padStart(40, "0"), author:"Ana", createdAt:"2026-12-01T10:00:00Z", subject:"Review note " + (i + 1),
  }))
  const open = await prepareChangesPanel(t)
  const { page, calls, errors } = await open(({query}) => {
    if (query.view === "history") return {body:{ok:true, history, more:false}}
    if (query.view !== "commit-files") return
    if (query.sha === history[25]!.sha) return {status:503, body:{ok:false}}
    if (query.sha === history[24]!.sha) return {body:{ok:true, commit:{
      sha:query.sha, filesChanged:1, linesAdded:2, linesDeleted:1, files:[{path:"notes.txt", added:2, deleted:1, originPath:null, binary:false}],
    }}}
  })
  await page.setViewportSize({width:320, height:520})
  await page.addStyleTag({content:await onboardingBrowserCss()})
  await page.locator("#root").evaluate(el => {(el as HTMLElement).className = "flex h-screen flex-col overflow-hidden"})
  await page.getByTestId("git-changes-summary").waitFor()
  await page.getByRole("tab", {name:"History"}).press("Enter")
  const rows = page.getByTestId("git-history-row")
  const back = page.getByTestId("git-history-back")
  const list = page.getByTestId("git-history")
  const focused = (el: Element) => el === document.activeElement
  const scroll = (el: Element) => el.scrollTop
  const results = []
  let step = 0
  async function capture() {
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/history-focus-" + (++step) + ".png", animations:"disabled"})
  }
  for (const index of [24, 25]) {
    const chosen = rows.nth(index)
    await rows.nth(index - 1).focus()
    await page.keyboard.press("Tab")
    assert.ok(await chosen.evaluate(focused))
    const offset = await list.evaluate(scroll)
    assert.ok(offset > 0)
    await capture()
    await page.keyboard.press("Enter")
    await page.getByTestId(index === 24 ? "git-history-summary" : "git-history-error").waitFor()
    assert.equal(await page.getByTestId("git-history-commit").getAttribute("data-sha"), history[index]!.sha)
    const atBack = await back.evaluate(focused)
    await capture()
    // Continue through Back even on the failing version to observe both transitions.
    await back.press("Enter")
    await chosen.waitFor()
    const after = await list.evaluate(scroll)
    const restored = await chosen.evaluate(focused)
    await capture()
    t.diagnostic(JSON.stringify({index, atBack, offset, after, restored}))
    results.push({atBack, restored, sameView:Math.abs(offset - after) <= 1})
  }
  assert.deepEqual(errors, [])
  assert.equal(calls.filter(c => c.method === "POST").length, 0)
  assert.equal(calls.filter(c => c.query.view === "history").length, 1)
  assert.deepEqual(calls.filter(c => c.query.view === "commit-files").map(c => c.query.sha), [history[24]!.sha, history[25]!.sha])
  assert.deepEqual(results, [24,25].map(() => ({atBack:true, restored:true, sameView:true})))
})
