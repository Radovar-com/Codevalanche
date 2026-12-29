import assert from "node:assert/strict"
import test from "node:test"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("History renders plus and minus before the correct totals and per-file counts in English and Arabic", async t => {
  const script = await bundleGitPanel(`
    import { createRoot } from "react-dom/client"
    import { CodevalancheStudioGitHistory } from "@/app/studio/_components/CodevalancheStudioGitHistory"
    import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
    window.show = async uiLocale => {
      installCodevalancheLocalizationSource(async () => ({settings:{uiLocale,timeFormat:"system"},writable:false}))
      await refreshCodevalancheLocalization({invalidate:true})
      createRoot(document.getElementById("root")).render(
        <div className="flex h-screen flex-col text-sm" dir={uiLocale === "ar" ? "rtl" : "ltr"}>
          <CodevalancheStudioGitHistory workspaceId="demo" />
        </div>)
    }
  `)
  const browser = await launchGitPanelBrowser(t)
  const css = await onboardingBrowserCss()
  const sha = "ac102db".padEnd(40, "0")
  const history = [{sha,author:"Ana",createdAt:"2026-12-01T10:00:00Z",subject:"Review notes"}]
  const files = [{path:"one.txt",added:12,deleted:3,originPath:null,binary:false},{path:"two.txt",added:3,deleted:7,originPath:null,binary:false}]
  const reversed: string[] = []
  for (const [i, locale] of ["en", "ar"].entries()) {
    const {page,errors} = await mountGitPanel(browser, script, ({query}) => {
      if (query.view === "history") return {body:{ok:true,history,more:false}}
      if (query.view === "commit-files" && query.sha === sha)
        return {body:{ok:true,commit:{sha,filesChanged:2,linesAdded:15,linesDeleted:10,files}}}
      return {status:404, body:{ok:false}}
    })
    await page.setViewportSize({width:320,height:420})
    await page.addStyleTag({content:css})
    await page.evaluate(lang => (window as typeof window & {show(lang:string):Promise<void>}).show(lang), locale)
    await page.getByTestId("git-history-row").press("Enter")
    await page.getByTestId("git-history-summary").waitFor()
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/history-signs-" + (i+1) + ".png"})
    // textContent alone still passes when the signs are painted to the right of their numbers.
    const metrics = await page.getByTestId(/^git-history-(summary|file)$/).evaluateAll(rows => rows.map(row => {
      const nodes = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
      const range = document.createRange()
      const left: number[] = []
      for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
        for (let n = 0; n < (node.textContent?.length ?? 0); n++) {
          range.setStart(node,n)
          range.setEnd(node,n+1)
          left.push(range.getBoundingClientRect().left)
        }
      }
      const text = row.textContent ?? ""
      const signs = [...text.matchAll(/[+−]\p{Nd}+/gu)].map(match => ({
        value:match[0], before:left[match.index]! < left[match.index+1]!,
      }))
      return {text, signs}
    }))
    t.diagnostic(JSON.stringify({locale,metrics}))
    assert.equal(metrics.length, 3)
    if (locale === "ar") assert.match(metrics[0]!.text, /الملفات/)
    for (const m of metrics) {
      assert.equal(m.signs.length, 2)
      for (const s of m.signs) if (!s.before) reversed.push(locale + " " + s.value)
    }
    assert.deepEqual(errors, [])
    await page.close()
  }
  assert.deepEqual(reversed, [])
})
