import assert from "node:assert/strict"
import test from "node:test"
import { changesEntry, changesStatus, prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Stage and Unstage show the selected file when another diff is open and send one file request at 420px", async t => {
  const mount = await prepareChangesPanel(t)
  const css = await onboardingBrowserCss()
  const missing: string[] = []
  const folder = "projects/international_release_documentation_and_examples/publication/"
  for (const action of ["stage", "unstage"] as const) {
    for (const sample of ["short", "nested"]) {
      const reading = sample === "short" ? "one.txt" : folder + "one/notes.txt"
      const target = sample === "short" ? "two.txt" : folder + "two/notes.txt"
      const group = action === "stage" ? "unstaged" : "staged"
      const rows = [reading, target].map(path => group === "unstaged" ? changesEntry(path)
        : { ...changesEntry(path, " "), indexStatus: "M" })
      const changes = changesStatus({ [group]:rows })
      const { page, calls, errors } = await mount(request => {
        if (request.query.view === "changes") return { body:{ ok:true, changes } }
        if (request.method === "POST") return { body:{ ok:true,
          changes:{ ...changes, [group]:[rows[0]], statusToken:"updated" } } }
      })
      const id = action + "-" + sample
      const shot = async (step: number) => {
        if (shotsFolder) await page.screenshot({
          path:shotsFolder + "/file-target-" + id + "-" + step + ".png", animations:"disabled",
        })
      }
      await page.setViewportSize({ width:420, height:680 })
      await page.addStyleTag({ content:css })
      const selected = page.getByTestId("git-change-select-" + group + ":" + target)
      const inspecting = page.getByTestId("git-change-open-" + group + ":" + reading)
      const button = page.getByTestId("git-changes-" + action)
      const posts = () => calls.filter(c => c.method === "POST").map(c => c.body)
      await selected.check()
      await button.waitFor()
      await shot(1)
      await inspecting.press("Enter")
      await page.getByTestId("git-changes-hunk-" + action + "-0").waitFor()
      assert.equal(await page.getByTestId("git-change-row-" + group + ":" + reading).getAttribute("data-active"), "true")
      assert.ok(await selected.isChecked())
      for (let i = 0; i < 6; i++) {
        if (await button.evaluate(el => document.activeElement === el)) break
        await page.keyboard.press("Tab")
      }
      assert.ok(await button.evaluate(el => el === document.activeElement && el.matches(":focus-visible")))
      await shot(2)
      const layout = await button.evaluate(el => {
        if (!(el instanceof HTMLButtonElement)) throw new Error("Expected a file action button")
        const bar = el.parentElement!
        const controls = [...bar.querySelectorAll("button")].map(b => b.getBoundingClientRect())
        const box = bar.getBoundingClientRect()
        return { label: el.innerText, fits: box.left >= 0 && box.right <= innerWidth + 1
          && bar.scrollWidth <= bar.clientWidth + 1 && el.scrollWidth <= el.clientWidth + 1
          && controls.every((b, i) => b.left >= box.left && b.right <= box.right + 1
            && (!i || b.left >= controls[i - 1]!.right || b.top >= controls[i - 1]!.bottom)),
          clipped: [...el.children].some(child => child.scrollWidth > child.clientWidth + 1) }
      })
      t.diagnostic(JSON.stringify({id, ...layout}))
      assert.ok(layout.fits && !layout.clipped, id + " keeps the whole action row visible")
      assert.ok(!layout.label.includes(reading))
      if (!layout.label.includes(target)) missing.push(id)
      assert.equal(posts().length, 0)
      await page.keyboard.press("Enter")
      await page.getByTestId("git-changes-hunks").waitFor({ state:"detached" })
      assert.deepEqual(posts(), [{ expectedRepositoryRoot:"/demo", action, paths:[target], statusToken:"token" }])
      assert.equal(await button.count(), 0)
      assert.deepEqual(errors, [])
      await page.close()
    }
  }
  assert.deepEqual(missing, [], "the file action should visibly name its single target, even with identical base names")
})
