import assert from "node:assert/strict"
import test from "node:test"
import { changesEntry, changesStatus, prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Review shows both complete paths before typing a commit message at 420 and 320 px", async t => {
  const mount = await prepareChangesPanel(t)
  const css = await onboardingBrowserCss()
  const folder = "projects/international_release_documentation_and_examples/publication/"
  const reading = folder + "one/notes.txt"
  const selected = folder + "two/notes.txt"
  const staged = [reading, selected].map(path => ({ ...changesEntry(path, " "), indexStatus: "M" }))
  const clipped: string[] = []
  for (const width of [420, 320]) {
    const { page, calls, errors } = await mount(request => {
      if (request.query.view === "changes") return { body: { ok: true, changes: changesStatus({ staged }) } }
      if (request.method === "POST") return { status: 405, body: { ok: false } }
    })
    await page.setViewportSize({ width, height: 680 })
    await page.addStyleTag({ content: css })
    await page.getByTestId("git-change-select-staged:" + selected).check()
    await page.getByTestId("git-change-open-staged:" + reading).press("Enter")
    await page.getByTestId("git-changes-hunk-unstage-0").waitFor()
    await page.evaluate(() => document.fonts.ready.then(() => undefined))

    const review = page.getByTestId("git-commit-review")
    const input = review.getByTestId("git-commit-message")
    const focusRoute: string[] = []
    for (const [step, id] of ["git-changes-unstage", "git-commit-message"].entries()) {
      const field = page.getByTestId(id)
      for (let i = 0; i < 24; i++) {
        if (await field.evaluate(el => document.activeElement === el)) break
        await page.keyboard.press("Tab")
        focusRoute.push(await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName ?? ""))
      }
      assert.ok(await field.evaluate(el => el === document.activeElement && el.matches(":focus-visible")), id + " via " + focusRoute.join(" → "))
      if (shotsFolder) await page.screenshot({
        path: shotsFolder + "/commit-review-" + width + "-" + (step + 1) + ".png", animations: "disabled",
      })
    }
    t.diagnostic(JSON.stringify({ width, focusRoute }))
    assert.equal(await input.inputValue(), "")
    assert.equal(await page.getByTestId("git-commit-submit").count(), 0)
    assert.deepEqual(calls.filter(call => call.method === "POST"), [])

    for (const [part, expected] of [["summary", "Committing 1 file: " + selected], ["remaining", "Remains staged: " + reading]] as const) {
      const line = review.getByTestId("git-commit-review-" + part)
      assert.equal(await line.innerText(), expected)
      // A clipped suffix can still be present in innerText. Check every rendered
      // fragment against the paragraph, the review and the visible viewport.
      const bounds = await line.evaluate(el => {
        const owner = el.closest('[data-testid="git-commit-review"]')!.getBoundingClientRect()
        const box = el.getBoundingClientRect()
        const left = Math.max(0, owner.left, box.left)
        const right = Math.min(innerWidth, owner.right, box.right)
        const top = Math.max(0, owner.top, box.top)
        const bottom = Math.min(innerHeight, owner.bottom, box.bottom)
        const range = document.createRange()
        range.selectNodeContents(el)
        const rects = [...range.getClientRects()].filter(r => r.width && r.height)
        const fits = rects.length > 0 && rects.every(r => r.left >= left - 1 && r.right <= right + 1 && r.top >= top - 1 && r.bottom <= bottom + 1)
        return { left, right, top, bottom, fragments: rects.length, furthest: Math.max(...rects.map(r => r.right)), fits }
      })
      t.diagnostic(JSON.stringify({ width, part, ...bounds }))
      if (!bounds.fits) clipped.push(width + " " + part)
    }
    assert.deepEqual(errors, [])
    await page.close()
  }
  assert.deepEqual(clipped, [], "the two folders with identical filenames must be distinguishable without horizontal scrolling")
})
