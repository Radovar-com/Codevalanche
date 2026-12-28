import assert from "node:assert/strict"
import test from "node:test"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("History keeps the short SHA and author outside the date on both screens in English and Arabic", async t => {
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
  const mixed: string[] = []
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
    const row = page.getByTestId("git-history-row")
    await row.waitFor()
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    for (const step of [1,2]) {
      if (step === 2) {
        await row.press("Enter")
        await page.getByTestId("git-history-summary").waitFor()
      }
      if (shotsFolder) await page.screenshot({path:shotsFolder + "/history-date-" + (i*2+step) + ".png"})
      const entry = step === 1 ? row : page.getByTestId("git-history-summary")
      const fields = await entry.evaluate((el, step) => {
        const metadata = (step === 1 ? el.lastElementChild : el.previousElementSibling)!
        const nodes = document.createTreeWalker(metadata, NodeFilter.SHOW_TEXT)
        const range = document.createRange()
        let text = ""
        const xs: number[] = []
        for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
          const value = node.textContent ?? ""
          text += value
          for (let k = 0; k < value.length; k++) {
            range.setStart(node,k)
            range.setEnd(node,k+1)
            xs.push(range.getBoundingClientRect().left)
          }
        }
        // A date can look split by the SHA even though textContent is intact.
        const span = (start:number, end:number) => {
          const visible = xs.slice(start,end).filter((_,j) => /[\p{L}\p{Nd}]/u.test(text[start+j]!))
          return {left:Math.min(...visible),right:Math.max(...visible)}
        }
        const authorAt = text.indexOf("Ana")
        return {text, direction:getComputedStyle(metadata).direction,
          sha:span(0,7), author:span(authorAt,authorAt+3), date:span(authorAt+3,text.length)}
      }, step)
      t.diagnostic(JSON.stringify({locale,step,fields}))
      assert.match(fields.text, /ac102db.*Ana.*2026/u)
      assert.equal(fields.direction, locale === "ar" ? "rtl" : "ltr")
      const {sha:code,author,date} = fields
      const separate = locale === "ar" ? date.right < author.left && author.right < code.left
        : code.right < author.left && author.right < date.left
      if (!separate) mixed.push(locale + " " + step)
    }
    assert.deepEqual(errors, [])
    await page.close()
  }
  assert.deepEqual(mixed, [])
})
