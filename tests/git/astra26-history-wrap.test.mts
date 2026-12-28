import assert from "node:assert/strict"
import test from "node:test"
import { changesAnswer } from "../_helpers/gitChangesPanelFixture.mts"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("German Git tabs keep their labels and clickable edges at 320px with larger text", async t => {
  const script = await bundleGitPanel(`
    import { createRoot } from "react-dom/client"
    import { CodevalancheStudioGitChangesPanel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
    import { CodevalancheStudioPaneControls } from "@/app/studio/_components/CodevalancheStudioPaneChrome"
    import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
    installCodevalancheLocalizationSource(async () => ({settings:{uiLocale:"de",timeFormat:"system"},writable:false}))
    refreshCodevalancheLocalization({invalidate:true}).then(() => {
      const controls = <CodevalancheStudioPaneControls kind="changes" name="Änderungen" maximized={false}
        onClose={() => {}} onToggleMaximized={() => {}} />
      createRoot(document.getElementById("root")).render(
        <div className="flex h-screen flex-col overflow-hidden">
          <CodevalancheStudioGitChangesPanel workspaceId="demo" headerControls={controls} />
        </div>)
    })
  `)
  const {page,calls,errors} = await mountGitPanel(await launchGitPanelBrowser(t), script, changesAnswer)
  await page.setViewportSize({width:320,height:520})
  await page.addStyleTag({content:await onboardingBrowserCss()})
  await page.getByTestId("git-changes-summary").waitFor()
  const tabs = page.getByTestId("git-changes-tabs")
  const history = tabs.getByRole("tab",{name:"Verlauf"})
  const changes = tabs.getByRole("tab",{name:"Änderungen"})
  const problems: string[] = []
  for (const [step,size] of [12,15,18,12].entries()) {
    await tabs.evaluate((strip, px) => strip.parentElement!.style.setProperty("--type-caption", px + "px"), size)
    if (step % 2 === 0) {
      await changes.press("End")
      await page.getByTestId("git-history-empty").waitFor()
    } else {
      await history.press("Home")
      await page.getByTestId("git-changes-summary").waitFor()
    }
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/history-wrap-" + (step+1) + ".png",animations:"disabled"})
    const results = await tabs.evaluate(strip => {
      const header = strip.closest("header, .cv-studio-panel-header")!
      const area = header.getBoundingClientRect()
      const box = strip.getBoundingClientRect()
      return [...header.querySelectorAll("button")].map(button => {
        const label = button.querySelector("[data-pane-tab-label]")
        const rect = button.getBoundingClientRect()
        const face = label ? button.parentElement!.getBoundingClientRect() : rect
        const fits = face.left >= -0.5 && face.right <= innerWidth + 0.5 && face.top >= area.top && face.bottom <= area.bottom
          && (!label || (face.left >= box.left - 0.5 && face.right <= box.right + 0.5 && label.scrollWidth <= label.clientWidth + 1))
        const clickable = [face.left + 3, face.right - 3].every(x => button.contains(document.elementFromPoint(x, face.top + face.height / 2)))
        return {name:button.getAttribute("aria-label"), fits, clickable, font:label ? parseFloat(getComputedStyle(label).fontSize) : null}
      })
    })
    t.diagnostic(JSON.stringify({size,results}))
    assert.equal(results.length, 7)
    assert.equal(results.filter(r => r.font === size).length, 4)
    for (const r of results) if (!r.fits || !r.clickable) problems.push(size + " " + r.name)
    assert.ok(await (step % 2 === 0 ? history : changes).evaluate(el => el === document.activeElement && el.getAttribute("aria-selected") === "true"))
  }
  assert.deepEqual(errors, [])
  assert.equal(calls.filter(c => c.method === "POST").length, 0)
  assert.deepEqual(problems, [])
})
