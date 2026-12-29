import assert from "node:assert/strict"
import test from "node:test"
import { changesAnswer } from "../_helpers/gitChangesPanelFixture.mts"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("History distinguishes files with the same name and long shared prefix before opening either", async t => {
  const script = await bundleGitPanel(`
    import { createRoot } from "react-dom/client"
    import { CodevalancheStudioGitChangesPanel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
    import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
    window.showHistory = async uiLocale => {
      installCodevalancheLocalizationSource(async () => ({settings:{uiLocale,timeFormat:"system"},writable:false}))
      await refreshCodevalancheLocalization({invalidate:true})
      createRoot(document.getElementById("root")).render(
        <div className="flex h-screen flex-col overflow-hidden" dir={uiLocale === "ar" ? "rtl" : "ltr"}>
          <CodevalancheStudioGitChangesPanel workspaceId="demo" />
        </div>)
    }
  `)
  const browser = await launchGitPanelBrowser(t)
  const css = await onboardingBrowserCss()
  const sha = "ac102db".padEnd(40, "0")
  const history = [{sha,author:"Ana",createdAt:"2026-12-01T10:00:00Z",subject:"Review notes"}]
  const paths = ["one", "two"].map(dir => "docs/international_release_documentation_and_examples/publication/" + dir + "/notes.txt")
  const files = paths.map(path => ({path,added:2,deleted:1,originPath:null,binary:false}))
  const clipped = []
  for (const [i, locale] of ["en", "de", "ar"].entries()) {
    const {page,calls,errors} = await mountGitPanel(browser, script, request => {
      if (request.query.view === "history") return {body:{ok:true,history,more:false}}
      if (request.query.view === "commit-files" && request.query.sha === sha)
        return {body:{ok:true,commit:{sha,filesChanged:2,linesAdded:4,linesDeleted:2,files}}}
      return changesAnswer(request)
    })
    await page.setViewportSize({width:320,height:520})
    await page.addStyleTag({content:css})
    await page.evaluate(lang => (window as typeof window & {showHistory(lang:string):Promise<void>}).showHistory(lang), locale)
    await page.getByTestId("git-changes-summary").waitFor()
    await page.getByTestId("git-changes-tabs").getByRole("tab").last().press("Enter")
    await page.getByTestId("git-history-row").press("Enter")
    const choices = page.getByTestId("git-history-file")
    await choices.first().press("Tab")
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/history-files-" + (i+1) + ".png",animations:"disabled"})
    const bounds = await choices.evaluateAll(buttons => buttons.map(button => {
      const label = button.firstElementChild!
      const rect = button.getBoundingClientRect()
      // The basename is short enough to move intact to the next line.
      const last = label.lastChild!
      const name = document.createRange()
      name.setStart(last, (last.textContent?.length ?? 0) - "notes.txt".length)
      name.setEnd(last, last.textContent!.length)
      return {text:label.textContent, focused:button === document.activeElement,
        wholeName:new Set([...name.getClientRects()].map(box => box.top)).size === 1,
        readable:label.scrollWidth <= label.clientWidth + 1 && label.scrollHeight <= label.clientHeight + 1
          && rect.x >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight && button.scrollWidth <= button.clientWidth + 1}
    }))
    t.diagnostic(JSON.stringify({locale,bounds}))
    assert.deepEqual(bounds.map(b => b.text), paths)
    assert.deepEqual(bounds.map(b => b.focused), [false,true])
    for (const b of bounds) if (!b.readable) clipped.push(locale + " " + b.text)
    for (const b of bounds) if (!b.wholeName) clipped.push(locale + " wrapped basename " + b.text)
    assert.equal(calls.filter(c => c.query.view === "commit-files").length, 1)
    assert.equal(calls.filter(c => c.query.view === "commit-diff" || c.method === "POST").length, 0)
    assert.deepEqual(errors, [])
    await page.close()
  }
  assert.deepEqual(clipped, [])
})
